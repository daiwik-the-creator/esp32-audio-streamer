/**
 * ESP32 Audio Streamer — Node.js Server
 *
 * Ports:
 *   UDP  5001 — answers WHO_IS_HOST discovery
 *   TCP  5000 — persistent connections from ESP32s
 *   HTTP 8080 — web app + REST API
 *   WS   8080 — real-time device & playback state to browser
 *
 * TCP protocol (→ ESP32):
 *   PLAY:<sampleRate>:<channels>:<bits>:<totalBytes>\n
 *   <raw PCM s16le bytes>
 *
 * REST API:
 *   GET  /api/devices
 *   POST /api/upload       { audio: file }    → { fileId, name, size }
 *   POST /api/play         { fileId }         → { ok, deviceCount }
 *   POST /api/pause
 *   POST /api/resume
 *   POST /api/volume       { level: 0-100 }
 *   DELETE /api/upload/:id
 */

const dgram     = require('dgram');
const net       = require('net');
const http      = require('http');
const path      = require('path');
const fs        = require('fs');
const { spawn } = require('child_process');

const express  = require('express');
const multer   = require('multer');
const { WebSocketServer } = require('ws');
const { v4: uuidv4 } = require('uuid');

process.on('uncaughtException', err => {
  console.error('[CRASH] Uncaught Exception:', err.stack || err);
  process.exit(1);
});

// ─── Config ──────────────────────────────────────────────────────────────────
const UDP_PORT  = 5001;
const TCP_PORT  = 5000;
const HTTP_PORT = 8080;
const CHUNK_SIZE = 2048; // bytes per send tick

const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ─── Device Registry ─────────────────────────────────────────────────────────
// Map<id, { id, ip, port, socket, connectedAt, status }>
const devices = new Map();

function deviceList() {
  return [...devices.values()].map(d => ({
    id: d.id, ip: d.ip, port: d.port,
    connectedAt: d.connectedAt, status: d.status,
  }));
}

// ─── Playlist State ────────────────────────────────────────────────────────────
let playlist = []; // Array of { fileId, name, size }
let currentTrackIndex = -1;

function broadcastPlaylist() {
  if (typeof broadcast === 'function') {
    broadcast({ type: 'playlist', playlist, currentTrackIndex });
  }
}

// ─── Playback State ──────────────────────────────────────────────────────────
let currentVolume  = 1.0;   // 0.0 – 1.0
let activePlayback = null;
// activePlayback: {
//   pcm: Buffer, offset: number, totalBytes: number,
//   paused: boolean, cancelled: boolean,
//   volume: number, sampleRate: number, channels: number, bits: number,
//   deviceIds: string[], tick: fn, timer: handle,
//   startTime: ms, pausedMs: ms, pauseStart: ms|null,
// }

function applyVolume(buf, scale) {
  // Always process per-chunk so real-time volume changes take effect immediately.
  const out = Buffer.alloc(buf.length);
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const s = buf.readInt16LE(i);
    const v = Math.max(-32768, Math.min(32767, Math.round(s * scale)));
    out.writeInt16LE(v, i);
  }
  return out;
}

function playbackInfo() {
  if (!activePlayback) {
    return {
      active: false,
      paused: false,
      progress: 0,
      currentTime: 0,
      duration: 0,
      volume: Math.round(currentVolume * 100)
    };
  }
  // Use real elapsed wall-clock time for progress so it reflects what the
  // ESP32 is actually playing, not how far ahead we've pre-buffered.
  const ap = activePlayback;
  const bytesPerSec = ap.sampleRate * ap.channels * (ap.bits / 8);
  const duration = ap.totalBytes / bytesPerSec;
  const refTime = ap.paused ? ap.pauseStart : Date.now();
  const elapsedMs = refTime - ap.startTime - ap.pausedMs;
  const currentTime = Math.min(elapsedMs / 1000, duration);
  const progress = duration > 0 ? currentTime / duration : 0;
  return {
    active:     true,
    paused:     ap.paused,
    progress,
    currentTime,
    duration,
    volume:     Math.round(ap.volume * 100),
    totalBytes: ap.totalBytes,
  };
}

// ─── UDP Discovery ────────────────────────────────────────────────────────────
const udpSock = dgram.createSocket('udp4');

udpSock.on('message', (msg, rinfo) => {
  if (msg.toString().trim() === 'WHO_IS_HOST') {
    console.log(`[UDP] Discovery from ${rinfo.address}:${rinfo.port}`);
    udpSock.send('HOST_HERE', rinfo.port, rinfo.address);
  }
});

udpSock.bind(UDP_PORT, () => {
  udpSock.setBroadcast(true);
  console.log(`[UDP] Discovery listening on :${UDP_PORT}`);
});

// ─── TCP Server ───────────────────────────────────────────────────────────────
const tcpServer = net.createServer((socket) => {
  const ip = socket.remoteAddress?.replace('::ffff:', '');
  let id = null;
  let buffer = '';

  console.log(`[TCP] Connection opened from ${ip}`);

  const cleanup = () => {
    if (!id || !devices.has(id)) return; // Guard against double execution or un-identified sockets
    console.log(`[TCP] Device disconnected: ${ip} (id=${id})`);
    devices.delete(id);
    // Remove from active playback device list
    if (activePlayback) {
      activePlayback.deviceIds = activePlayback.deviceIds.filter(x => x !== id);
    }
    broadcastDevices();
  };

  socket.on('data', (data) => {
    // If not identified yet, parse the IDENT header
    if (!id) {
      buffer += data.toString();
      const nlIdx = buffer.indexOf('\n');
      if (nlIdx !== -1) {
        const line = buffer.substring(0, nlIdx).trim();
        buffer = buffer.substring(nlIdx + 1);

        if (line.startsWith('IDENT:')) {
          const mac = line.substring(6).trim();
          // Normalize MAC as ID, e.g. "esp32_AABBCCDDEEFF"
          id = `esp32_${mac.replace(/:/g, '')}`;

          // Check if there was an old connection for this ID and destroy it
          const existing = devices.get(id);
          if (existing && existing.socket) {
            existing.socket.destroy();
          }

          devices.set(id, {
            id, ip, port: socket.remotePort, socket,
            connectedAt: new Date().toISOString(), status: 'idle',
            lastSeen: Date.now(),
          });

          // Sync new/reconnected device with active playback immediately
          if (typeof activePlayback !== 'undefined' && activePlayback && !activePlayback.cancelled) {
            const activeTrack = playlist[currentTrackIndex];
            const hexColor = activeTrack && activeTrack.color ? activeTrack.color.replace('#', '') : 'FFFFFF';
            const remainingBytes = activePlayback.totalBytes - activePlayback.offset;
            const header = `PLAY:${activePlayback.sampleRate}:${activePlayback.channels}:${activePlayback.bits}:${remainingBytes}:${hexColor}\n`;
            socket.write(header);
            if (!activePlayback.deviceIds.includes(id)) {
              activePlayback.deviceIds.push(id);
            }
            devices.get(id).status = 'playing';
          }

          console.log(`[TCP] Device identified: ${ip} (id=${id}, MAC=${mac})`);
          broadcastDevices();

          // If there is leftover data, emit it to be processed
          if (buffer) {
            socket.emit('data', Buffer.from(buffer));
            buffer = '';
          }
        } else {
          console.error(`[TCP] Invalid handshake from ${ip}: ${line}`);
          socket.destroy();
        }
      }
      return;
    }

    // Normal data handling after identification
    const msg = data.toString().trim();
    if (msg.includes('PING')) {
      if (devices.has(id)) devices.get(id).lastSeen = Date.now();
      return;
    }
    if (msg) console.log(`[ESP32:${id}] ${msg}`);
  });

  socket.on('close', cleanup);
  socket.on('error', (err) => {
    const devId = id || 'un-identified';
    console.error(`[TCP] Socket error (${devId}): ${err.message}`);
    cleanup();
  });
});

tcpServer.listen(TCP_PORT, () => {
  console.log(`[TCP] Server listening on :${TCP_PORT}\n`);
});

// ─── Dead Socket Reaper ───────────────────────────────────────────────────────
// Check every 1s for devices that haven't sent a PING in >3.5s
setInterval(() => {
  const now = Date.now();
  for (const [id, d] of devices.entries()) {
    if (now - d.lastSeen > 3500) {
      console.log(`[TCP] Device timed out (power lost?): ${d.ip} (id=${id})`);
      d.socket.destroy(); // Triggers 'error' and 'close' handlers to run cleanup()
    }
  }
}, 1000);

// ─── Express App ──────────────────────────────────────────────────────────────
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (req, file, cb) => cb(null, `${uuidv4()}${path.extname(file.originalname)}`),
});
const upload = multer({
  storage,
  fileFilter: (req, file, cb) => cb(null, /audio\//.test(file.mimetype)),
  limits: { fileSize: 100 * 1024 * 1024 },
});

// GET /api/devices
app.get('/api/devices', (req, res) => res.json(deviceList()));

// GET /api/playback
app.get('/api/playback', (req, res) => res.json(playbackInfo()));

// GET /api/playlist
app.get('/api/playlist', (req, res) => {
  res.json({ playlist, currentTrackIndex });
});

// POST /api/playlist/:fileId/color
app.post('/api/playlist/:fileId/color', (req, res) => {
  const { fileId } = req.params;
  const { color } = req.body;
  if (!color || !/^#[0-9A-F]{6}$/i.test(color)) {
    return res.status(400).json({ error: 'Valid hex color (e.g. #ff0000) required' });
  }

  const track = playlist.find(f => f.fileId === fileId);
  if (!track) return res.status(404).json({ error: 'Track not found' });

  track.color = color;
  console.log(`[PLAYLIST] Set color for ${track.name} to ${color}`);
  
  // If the track is currently playing, send a live update to the ESP32 by restarting the track from the current offset
  if (activePlayback && currentTrackIndex === playlist.findIndex(f => f.fileId === fileId)) {
    const hexColor = color.replace('#', '');
    const remainingBytes = activePlayback.totalBytes - activePlayback.offset;
    const newHeader = `PLAY:${activePlayback.sampleRate}:${activePlayback.channels}:${activePlayback.bits}:${remainingBytes}:${hexColor}\n`;
    
    const ap = activePlayback;
    ap.transitionId = (ap.transitionId || 0) + 1;
    const currentTid = ap.transitionId;
    ap.transitioning = true;
    
    ap.deviceIds.forEach(devId => {
      const d = devices.get(devId);
      if (d?.socket && !d.socket.destroyed) {
        d.socket.write('__STOP__');
        setTimeout(() => {
          if (ap.cancelled) return;
          if (d?.socket && !d.socket.destroyed) d.socket.write(newHeader);
        }, 50);
      }
    });

    setTimeout(() => {
      if (ap && ap.transitionId === currentTid) {
        ap.transitioning = false;
      }
    }, 60);
  }

  broadcastPlaylist();
  res.json({ ok: true });
});

// POST /api/upload
app.post('/api/upload', upload.single('audio'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio file provided' });
  console.log(`[HTTP] Uploaded: ${req.file.originalname} → ${req.file.filename}`);
  
  const fileObj = {
    fileId: req.file.filename,
    name: req.file.originalname,
    size: req.file.size,
    color: '#7c6aff' // default premium color
  };
  playlist.push(fileObj);
  if (currentTrackIndex === -1) currentTrackIndex = 0;
  
  broadcastPlaylist();
  res.json(fileObj);
});

// POST /api/play
app.post('/api/play', (req, res) => {
  let fileId = req.body.fileId;
  
  if (fileId) {
    const idx = playlist.findIndex(f => f.fileId === fileId);
    if (idx !== -1) currentTrackIndex = idx;
  } else {
    if (currentTrackIndex < 0 || currentTrackIndex >= playlist.length) {
      return res.status(400).json({ error: 'Playlist is empty' });
    }
    fileId = playlist[currentTrackIndex].fileId;
  }

  const filePath = path.join(UPLOAD_DIR, fileId);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });

  const connected = [...devices.values()];
  if (connected.length === 0) return res.status(400).json({ error: 'No ESP32 devices connected' });

  connected.forEach(d => {
    if (d.status !== 'playing') {
      d.status = 'preparing';
    }
  });
  broadcastDevices();
  broadcastPlaylist();

  res.json({ ok: true, deviceCount: connected.length });

  decodeAndStream(filePath, connected);
});

// POST /api/next
app.post('/api/next', (req, res) => {
  if (playlist.length === 0) return res.status(400).json({ error: 'Playlist empty' });
  currentTrackIndex = (currentTrackIndex + 1) % playlist.length;
  
  const fileId = playlist[currentTrackIndex].fileId;
  const filePath = path.join(UPLOAD_DIR, fileId);
  const connected = [...devices.values()];
  
  if (connected.length > 0) decodeAndStream(filePath, connected);
  broadcastPlaylist();
  res.json({ ok: true });
});

// POST /api/prev
app.post('/api/prev', (req, res) => {
  if (playlist.length === 0) return res.status(400).json({ error: 'Playlist empty' });
  currentTrackIndex = (currentTrackIndex - 1 + playlist.length) % playlist.length;
  
  const fileId = playlist[currentTrackIndex].fileId;
  const filePath = path.join(UPLOAD_DIR, fileId);
  const connected = [...devices.values()];
  
  if (connected.length > 0) decodeAndStream(filePath, connected);
  broadcastPlaylist();
  res.json({ ok: true });
});

// POST /api/pause
app.post('/api/pause', (req, res) => {
  console.log('[HTTP] Pause requested');
  if (!activePlayback) {
    console.log('[HTTP] Pause failed: nothing playing');
    return res.status(400).json({ error: 'Nothing playing' });
  }
  activePlayback.paused = true;
  activePlayback.pauseStart = Date.now();  // record when we paused
  if (activePlayback.timer) {
    clearTimeout(activePlayback.timer);
    activePlayback.timer = null;
  }
  broadcastPlayback();
  res.json({ ok: true });
});

// POST /api/resume
app.post('/api/resume', (req, res) => {
  console.log('[HTTP] Resume requested');
  if (!activePlayback) {
    console.log('[HTTP] Resume failed: nothing playing');
    return res.status(400).json({ error: 'Nothing playing' });
  }
  if (!activePlayback.paused) return res.json({ ok: true });
  // Accumulate time spent paused so the elapsed-time calculation stays correct
  activePlayback.pausedMs += Date.now() - activePlayback.pauseStart;
  activePlayback.pauseStart = null;
  activePlayback.paused = false;
  broadcastPlayback();
  const pb = activePlayback;
  pb.timer = setTimeout(pb.tick, 0);
  res.json({ ok: true });
});

// POST /api/seek { percentage: 0-1 }
app.post('/api/seek', (req, res) => {
  const { percentage } = req.body;
  console.log(`[HTTP] Seek requested to ${Math.round(percentage * 100)}%`);
  
  if (!activePlayback) {
    return res.status(400).json({ error: 'Nothing playing' });
  }
  if (typeof percentage !== 'number' || percentage < 0 || percentage > 1) {
    return res.status(400).json({ error: 'Invalid percentage' });
  }

  const ap = activePlayback;
  const bytesPerFrame = ap.channels * (ap.bits / 8);
  
  let targetOffset = Math.floor(ap.totalBytes * percentage);
  // Align to frame boundary to prevent static noise
  targetOffset -= (targetOffset % bytesPerFrame);
  
  ap.offset = targetOffset;
  
  // Recalculate drift variables so the new position matches current elapsed time
  const newElapsedMs = (targetOffset / ap.bytesPerSec) * 1000;
  ap.pausedMs = 0;
  ap.startTime = Date.now() - newElapsedMs;
  if (ap.paused) ap.pauseStart = Date.now();
  
  // Reset ESP32 state because remaining bytes changed
  const activeTrack = playlist[currentTrackIndex];
  const hexColor = activeTrack && activeTrack.color ? activeTrack.color.replace('#', '') : 'FFFFFF';
  const remainingBytes = ap.totalBytes - ap.offset;
  const newHeader = `PLAY:${ap.sampleRate}:${ap.channels}:${ap.bits}:${remainingBytes}:${hexColor}\n`;

  ap.transitionId = (ap.transitionId || 0) + 1;
  const currentTid = ap.transitionId;
  ap.transitioning = true;

  ap.deviceIds.forEach(devId => {
    const d = devices.get(devId);
    if (d?.socket && !d.socket.destroyed) {
      d.socket.write('__STOP__');
      setTimeout(() => {
        if (ap.cancelled) return;
        if (d?.socket && !d.socket.destroyed) {
          d.socket.write(newHeader);
        }
      }, 50);
    }
  });

  setTimeout(() => {
    if (ap && ap.transitionId === currentTid) {
      ap.transitioning = false;
    }
  }, 60);

  broadcastPlayback();
  res.json({ ok: true });
});

// POST /api/volume  { level: 0-100 }
app.post('/api/volume', (req, res) => {
  const level = Number(req.body.level);
  console.log(`[HTTP] Volume change requested: ${level}%`);
  if (isNaN(level)) return res.status(400).json({ error: 'level required (0-100)' });
  currentVolume = Math.max(0, Math.min(100, level)) / 100;
  if (activePlayback) {
    activePlayback.volume = currentVolume;
    console.log(`[AUDIO] Active playback volume scaled to ${currentVolume}`);
  }
  broadcastPlayback();
  res.json({ ok: true });
});

// DELETE /api/playlist/:fileId
app.delete('/api/playlist/:fileId', (req, res) => {
  const { fileId } = req.params;
  const idx = playlist.findIndex(f => f.fileId === fileId);
  if (idx === -1) {
    return res.status(404).json({ error: 'Track not found in playlist' });
  }

  // Remove from playlist
  playlist.splice(idx, 1);

  // If the deleted track was the currently playing one, we stop playback
  let stopped = false;
  if (idx === currentTrackIndex) {
    // Stop playback
    currentDecodeId++; // Invalidate any pending decode
    
    if (activeFfmpeg) {
      activeFfmpeg.kill('SIGKILL');
      activeFfmpeg = null;
    }
    if (activePlayback) {
      if (activePlayback.timer) clearTimeout(activePlayback.timer);
      activePlayback.cancelled = true;
      activePlayback = null;
    }
    // Set devices back to idle and send __STOP__ command to reset state machine
    for (const d of devices.values()) {
      d.status = 'idle';
      if (d.socket && !d.socket.destroyed) {
        try {
          d.socket.write('__STOP__');
        } catch (e) {
          console.error('[TCP] Error sending STOP command:', e.message);
        }
      }
    }
    stopped = true;

    // Adjust currentTrackIndex
    if (playlist.length === 0) {
      currentTrackIndex = -1;
    } else {
      // Keep playing the same index if it's still valid, otherwise point to the last track
      if (currentTrackIndex >= playlist.length) {
        currentTrackIndex = playlist.length - 1;
      }
    }
  } else if (idx < currentTrackIndex) {
    // Decrement currentTrackIndex since the removed item was before it
    currentTrackIndex--;
  }

  // Delete physical file
  const fp = path.join(UPLOAD_DIR, fileId);
  try {
    if (fs.existsSync(fp)) {
      fs.unlinkSync(fp);
    }
  } catch (err) {
    console.error(`Failed to delete file ${fileId}:`, err);
  }

  broadcastPlaylist();
  if (stopped) {
    broadcastPlayback();
    broadcastDevices();
  }

  res.json({ ok: true });
});

// POST /api/stop
app.post('/api/stop', (req, res) => {
  console.log('[HTTP] Stop streaming requested');

  currentDecodeId++; // Invalidate any pending decode

  if (activeFfmpeg) {
    activeFfmpeg.kill('SIGKILL');
    activeFfmpeg = null;
  }

  if (activePlayback) {
    if (activePlayback.timer) {
      clearTimeout(activePlayback.timer);
    }
    activePlayback.cancelled = true;
    activePlayback = null;
  }

  // Set all device status back to idle and send __STOP__ command to reset state machine
  for (const d of devices.values()) {
    d.status = 'idle';
    if (d.socket && !d.socket.destroyed) {
      try {
        d.socket.write('__STOP__');
      } catch (e) {
        console.error('[TCP] Error sending STOP command:', e.message);
      }
    }
  }

  broadcastPlayback();
  broadcastDevices();

  res.json({ ok: true });
});


// ─── Audio Streaming ──────────────────────────────────────────────────────────
//
// Architecture: drift-compensated wall-clock pacing
//   - We poll every TICK_MS (10ms).
//   - On each tick, compute how many bytes SHOULD have been sent by now
//     (real elapsed time × bytes-per-second) plus LOOKAHEAD_BYTES.
//   - Send a burst of CHUNK_SIZE chunks until we've filled up to that target.
//   - Because we base the target on real wall-clock time, any timer jitter is
//     automatically corrected on the next tick — no drift accumulates.
//   - LOOKAHEAD_BYTES (250 ms) keeps the ESP32's TCP + I2S buffers pre-filled
//     so that jitter never causes the I2S DMA to starve and produce silence.
//
const TICK_MS         = 10;    // polling interval (ms)
const LOOKAHEAD_SEC   = 0.25;  // how far ahead to pre-buffer (seconds)

let currentDecodeId = 0;
let activeFfmpeg = null;

function decodeAndStream(filePath, targetDevices) {
  console.log(`[AUDIO] Decoding: ${path.basename(filePath)}`);

  currentDecodeId++;
  const decodeId = currentDecodeId;

  if (activeFfmpeg) {
    activeFfmpeg.kill('SIGKILL');
    activeFfmpeg = null;
  }

  // Cancel previous playback
  if (activePlayback) {
    if (activePlayback.timer) clearTimeout(activePlayback.timer);
    activePlayback.cancelled = true;
    
    // Write __STOP__ to all active devices to cleanly put them back in State::IDLE
    activePlayback.deviceIds.forEach(devId => {
      const d = devices.get(devId);
      if (d?.socket && !d.socket.destroyed) {
        try {
          d.socket.write('__STOP__');
        } catch (e) {
          console.error('[TCP] Error sending STOP command:', e.message);
        }
      }
    });
    
    activePlayback = null;
  }

  // Set all target devices back to preparing status
  targetDevices.forEach(d => {
    d.status = 'preparing';
  });

  const chunks = [];

  const ffmpeg = spawn('ffmpeg', [
    '-i', filePath,
    '-f', 's16le', '-ar', '44100', '-ac', '1', '-acodec', 'pcm_s16le',
    'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  activeFfmpeg = ffmpeg;

  ffmpeg.stderr.on('data', () => {});
  ffmpeg.stdout.on('data', c => chunks.push(c));

  ffmpeg.stdout.on('end', () => {
    if (decodeId !== currentDecodeId) return; // Stale, abort
    activeFfmpeg = null;
    const pcm = Buffer.concat(chunks);
    const totalBytes  = pcm.length;
    const sampleRate  = 44100, channels = 1, bits = 16;
    const bytesPerSec = sampleRate * channels * (bits / 8);   // 88200 B/s
    const lookahead   = Math.floor(bytesPerSec * LOOKAHEAD_SEC); // bytes

    console.log(
      `[AUDIO] PCM ready: ${totalBytes} bytes ` +
      `(${(totalBytes / bytesPerSec).toFixed(2)}s) | ` +
      `lookahead=${LOOKAHEAD_SEC * 1000}ms tick=${TICK_MS}ms`
    );

    const state = {
      pcm, offset: 0, totalBytes,
      paused: false, cancelled: false, transitioning: false, transitionId: 0,
      volume: currentVolume,
      sampleRate, channels, bits, bytesPerSec,
      deviceIds: targetDevices.map(d => d.id),
      timer: null,
      startTime:  Date.now(),  // wall-clock when streaming started
      pausedMs:   0,           // total ms spent in paused state
      pauseStart: null,        // wall-clock when current pause began
      lastBroadcastSec: -1,
    };

    state.tick = () => {
      state.timer = null;
      if (decodeId !== currentDecodeId) return; // Stale tick, abort
      if (state.cancelled || state.paused) return;

      if (state.transitioning) {
        state.timer = setTimeout(state.tick, TICK_MS);
        return;
      }

      // Real elapsed playback time (excludes paused periods)
      const elapsed = Date.now() - state.startTime - state.pausedMs;

      // ── Completion check ─────────────────────────────────────────────────
      // Wait until the real clock catches up with the total audio duration
      // (so the UI shows 100% and "complete" fires at the right moment).
      if (state.offset >= state.totalBytes) {
        const durationMs = state.totalBytes / state.bytesPerSec * 1000;
        if (elapsed >= durationMs) {
          console.log('[AUDIO] Playback complete');
          // Update device statuses to idle on the server since they transitioned back to State::IDLE on their own
          for (const d of devices.values()) {
            d.status = 'idle';
          }
          activePlayback = null;
          broadcastDevices();
          broadcastPlayback();

          // Auto-advance to next track in playlist
          if (playlist.length > 0 && currentTrackIndex < playlist.length - 1) {
            currentTrackIndex++;
            console.log(`[AUDIO] Auto-advancing to track ${currentTrackIndex}`);
            const nextFile = playlist[currentTrackIndex];
            const nextPath = path.join(UPLOAD_DIR, nextFile.fileId);
            const connected = [...devices.values()];
            if (connected.length > 0) decodeAndStream(nextPath, connected);
            broadcastPlaylist();
          }
        } else {
          // All data sent but ESP32 is still playing from its buffer — wait
          broadcastPlayback();
          state.timer = setTimeout(state.tick, TICK_MS);
        }
        return;
      }

      // ── How far ahead should we have sent by now? ─────────────────────────
      const bytesPerFrame = state.channels * (state.bits / 8);
      let targetOffset = Math.min(
        Math.floor(elapsed * state.bytesPerSec / 1000) + lookahead,
        state.totalBytes
      );
      // ALWAYS align to frame boundary (2 bytes for 16-bit mono) so we don't 
      // slice in the middle of a 16-bit sample, which would shift the high/low
      // bytes for all future chunks and create ear-destroying white noise.
      targetOffset -= (targetOffset % bytesPerFrame);

      // ── Send all chunks up to the target ─────────────────────────────────
      while (state.offset < targetOffset) {
        const end   = Math.min(state.offset + CHUNK_SIZE, targetOffset);
        const chunk = state.pcm.slice(state.offset, end);
        state.offset = end;

        const scaled = applyVolume(chunk, state.volume);
        state.deviceIds.forEach(devId => {
          const d = devices.get(devId);
          if (d?.socket && !d.socket.destroyed) d.socket.write(scaled);
        });
      }

      // ── Broadcast progress once per second ───────────────────────────────
      const elapsedSec = Math.floor(elapsed / 1000);
      if (elapsedSec !== state.lastBroadcastSec) {
        state.lastBroadcastSec = elapsedSec;
        broadcastPlayback();
      }

      state.timer = setTimeout(state.tick, TICK_MS);
    };

    activePlayback = state;

    // Send PLAY header then kick off the first tick immediately
    const activeTrack = playlist[currentTrackIndex];
    const hexColor = activeTrack && activeTrack.color ? activeTrack.color.replace('#', '') : 'FFFFFF';
    const header = `PLAY:${sampleRate}:${channels}:${bits}:${totalBytes}:${hexColor}\n`;
    let statusChanged = false;
    state.deviceIds.forEach(devId => {
      const d = devices.get(devId);
      if (d?.socket) {
        if (d.status !== 'playing') {
          d.socket.write(header);
          d.status = 'playing';
          statusChanged = true;
        }
      }
    });

    if (statusChanged) {
      broadcastDevices();
    }

    broadcastPlayback();
    state.timer = setTimeout(state.tick, 0);
  });

  ffmpeg.on('error', err => {
    console.error('[AUDIO] ffmpeg error:', err.message);
    targetDevices.forEach(d => { d.status = 'error'; });
    broadcastDevices();
  });
}

// ─── WebSocket ────────────────────────────────────────────────────────────────
const httpServer = http.createServer(app);
const wss = new WebSocketServer({ server: httpServer });

function broadcastDevices() {
  broadcast({ type: 'devices', data: deviceList() });
}

function broadcastPlayback() {
  broadcast({ type: 'playback', data: playbackInfo() });
}

function broadcast(obj) {
  const payload = JSON.stringify(obj);
  wss.clients.forEach(ws => {
    if (ws.readyState === 1) ws.send(payload);
  });
}

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'devices',  data: deviceList() }));
  ws.send(JSON.stringify({ type: 'playback', data: playbackInfo() }));
  ws.send(JSON.stringify({ type: 'playlist', playlist, currentTrackIndex }));
});

httpServer.listen(HTTP_PORT, () => {
  console.log(`\n🎵 ESP32 Audio Streamer running at http://localhost:${HTTP_PORT}\n`);
});
