/**
 * ESP32 Audio Streamer — Frontend JS
 * Handles: WebSocket updates, file upload, audio preview, stream/pause/resume/volume
 */

// ─── State ────────────────────────────────────────────────────────────────────
let ws           = null;
let playlist     = [];
let currentTrackIndex = -1;
let devices      = [];
let isStreaming  = false;
let playback     = { active: false, paused: false, progress: 0, volume: 100 };
let prevVolume   = 100; // for mute toggle
let isDragging   = false;

// ─── DOM Refs ─────────────────────────────────────────────────────────────────
const wsIndicator       = document.getElementById('wsIndicator');
const wsLabel           = wsIndicator.querySelector('.ws-label');
const deviceList        = document.getElementById('deviceList');
const deviceCountBadge  = document.getElementById('deviceCountBadge');
const emptyState        = document.getElementById('emptyState');

const uploadZone        = document.getElementById('uploadZone');
const fileInput         = document.getElementById('fileInput');
const uploadTitle       = document.getElementById('uploadTitle');
const uploadHint        = document.getElementById('uploadHint');
const uploadProgress    = document.getElementById('uploadProgress');
const uploadProgressBar = document.getElementById('uploadProgressBar');

const playlistContainer = document.getElementById('playlistContainer');
const playlistList      = document.getElementById('playlistList');
const prevBtn           = document.getElementById('prevBtn');
const nextBtn           = document.getElementById('nextBtn');

const previewSection    = document.getElementById('previewSection');
const audioPreview      = document.getElementById('audioPreview');

const streamBtn         = document.getElementById('streamBtn');
const streamBtnText     = document.getElementById('streamBtnText');
const stopStreamBtn     = document.getElementById('stopStreamBtn');
const streamStatus      = document.getElementById('streamStatus');
const streamStatusFill  = document.getElementById('streamStatusFill');
const streamStatusText  = document.getElementById('streamStatusText');

const playbackControls  = document.getElementById('playbackControls');
const progressFill      = document.getElementById('progressFill');
const timeCurrent       = document.getElementById('timeCurrent');
const timeDuration      = document.getElementById('timeDuration');
const pauseBtn          = document.getElementById('pauseBtn');
const iconPause         = document.getElementById('iconPause');
const iconPlay          = document.getElementById('iconPlay');
const volumeSlider      = document.getElementById('volumeSlider');
const volLabel          = document.getElementById('volLabel');
const volMuteBtn        = document.getElementById('volMuteBtn');
const iconVol           = document.getElementById('iconVol');
const iconMute          = document.getElementById('iconMute');

const toastContainer    = document.getElementById('toastContainer');

// ─── WebSocket ────────────────────────────────────────────────────────────────
function connectWS() {
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${protocol}://${location.host}`);

  ws.addEventListener('open', () => {
    wsIndicator.className = 'ws-indicator connected';
    wsLabel.textContent = 'Connected';
  });

  ws.addEventListener('message', (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.type === 'devices')  handleDeviceUpdate(msg.data);
      if (msg.type === 'playback') handlePlaybackUpdate(msg.data);
      if (msg.type === 'playlist') handlePlaylistUpdate(msg.playlist, msg.currentTrackIndex);
    } catch (e) { console.error('WS parse error:', e); }
  });

  ws.addEventListener('close', () => {
    wsIndicator.className = 'ws-indicator error';
    wsLabel.textContent = 'Disconnected';
    setTimeout(connectWS, 2000);
  });

  ws.addEventListener('error', () => {
    wsIndicator.className = 'ws-indicator error';
    wsLabel.textContent = 'Error';
  });
}

// ─── Playback State ───────────────────────────────────────────────────────────
function handlePlaybackUpdate(data) {
  if (isDragging) return;

  playback = data;

  // Update controls panel idle state
  if (data.active) {
    playbackControls.classList.remove('idle');
    pauseBtn.disabled = false;
    isStreaming = true;
    stopStreamBtn.disabled = false;
  } else {
    playbackControls.classList.add('idle');
    pauseBtn.disabled = true;
    isStreaming = false;
    streamStatus.style.display = 'none';
    stopStreamBtn.disabled = true;
  }

  // Progress bar
  progressFill.style.width = `${(data.progress * 100).toFixed(1)}%`;

  // Time labels
  timeCurrent.textContent = formatMMSS(data.currentTime);
  timeDuration.textContent = formatMMSS(data.duration);

  // Pause / play icon
  if (data.paused) {
    iconPause.style.display = 'none';
    iconPlay.style.display  = '';
    pauseBtn.classList.add('paused');
  } else {
    iconPause.style.display = '';
    iconPlay.style.display  = 'none';
    pauseBtn.classList.remove('paused');
  }

  // Volume (only update slider if the user isn't dragging)
  if (document.activeElement !== volumeSlider) {
    volumeSlider.value = data.volume;
    volLabel.textContent = `${data.volume}%`;
    updateMuteIcon(data.volume);
  }

  updateStreamBtn();
}

function updateMuteIcon(vol) {
  if (vol === 0) {
    iconVol.style.display  = 'none';
    iconMute.style.display = '';
  } else {
    iconVol.style.display  = '';
    iconMute.style.display = 'none';
  }
}

// ─── Pause / Resume ───────────────────────────────────────────────────────────
pauseBtn.addEventListener('click', async () => {
  try {
    const endpoint = playback.paused ? '/api/resume' : '/api/pause';
    const res = await fetch(endpoint, { method: 'POST' });
    if (!res.ok) throw new Error((await res.json()).error);
  } catch (err) {
    showToast(err.message, 'error');
  }
});

nextBtn.addEventListener('click', async () => {
  try {
    const res = await fetch('/api/next', { method: 'POST' });
    if (!res.ok) throw new Error((await res.json()).error);
  } catch (err) { showToast(err.message, 'error'); }
});

prevBtn.addEventListener('click', async () => {
  try {
    const res = await fetch('/api/prev', { method: 'POST' });
    if (!res.ok) throw new Error((await res.json()).error);
  } catch (err) { showToast(err.message, 'error'); }
});

// ─── Seek ─────────────────────────────────────────────────────────────────────
const progressTrack = document.getElementById('progressTrack');
const progressRow = progressTrack.closest('.progress-row') || progressTrack;

function getScrubPercentage(clientX) {
  const rect = progressTrack.getBoundingClientRect();
  const percentage = (clientX - rect.left) / rect.width;
  return Math.max(0, Math.min(1, percentage));
}

function updateScrubUI(percentage) {
  progressFill.style.width = `${percentage * 100}%`;
  if (playback && playback.duration) {
    timeCurrent.textContent = formatMMSS(percentage * playback.duration);
  }
}

progressRow.addEventListener('mousedown', (e) => {
  if (!playback.active) return;
  isDragging = true;
  progressRow.classList.add('dragging');

  const percentage = getScrubPercentage(e.clientX);
  updateScrubUI(percentage);

  function onMouseMove(moveEvent) {
    const pct = getScrubPercentage(moveEvent.clientX);
    updateScrubUI(pct);
  }

  async function onMouseUp(upEvent) {
    isDragging = false;
    progressRow.classList.remove('dragging');
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);

    const finalPct = getScrubPercentage(upEvent.clientX);
    try {
      const res = await fetch('/api/seek', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ percentage: finalPct }),
      });
      if (!res.ok) throw new Error((await res.json()).error);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mouseup', onMouseUp);
});

// ─── Volume ───────────────────────────────────────────────────────────────────
let volumeDebounceTimer = null;

volumeSlider.addEventListener('input', () => {
  const level = Number(volumeSlider.value);
  volLabel.textContent = `${level}%`;
  updateMuteIcon(level);

  // Debounce API calls to avoid flooding
  clearTimeout(volumeDebounceTimer);
  volumeDebounceTimer = setTimeout(() => sendVolume(level), 80);
});

volMuteBtn.addEventListener('click', () => {
  const current = Number(volumeSlider.value);
  if (current > 0) {
    prevVolume = current;
    sendVolume(0);
    volumeSlider.value = 0;
    volLabel.textContent = '0%';
    updateMuteIcon(0);
  } else {
    sendVolume(prevVolume);
    volumeSlider.value = prevVolume;
    volLabel.textContent = `${prevVolume}%`;
    updateMuteIcon(prevVolume);
  }
});

async function sendVolume(level) {
  try {
    const res = await fetch('/api/volume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ─── Device Rendering ─────────────────────────────────────────────────────────
function handleDeviceUpdate(newDevices) {
  const prevCount = devices.length;
  devices = newDevices;

  if (newDevices.length > prevCount) {
    const newest = newDevices[newDevices.length - 1];
    showToast(`ESP32 connected: ${newest.ip}`, 'success');
  } else if (newDevices.length < prevCount) {
    showToast('An ESP32 device disconnected', 'info');
  }

  renderDevices();
  updateStreamBtn();
}

function renderDevices() {
  deviceCountBadge.textContent = devices.length;

  if (devices.length === 0) {
    emptyState.style.display = '';
    [...deviceList.querySelectorAll('.device-card')].forEach(el => el.remove());
    return;
  }
  emptyState.style.display = 'none';

  const currentIds = new Set(devices.map(d => d.id));
  [...deviceList.querySelectorAll('.device-card')].forEach(el => {
    if (!currentIds.has(el.dataset.id)) el.remove();
  });

  devices.forEach(device => {
    let card = deviceList.querySelector(`.device-card[data-id="${device.id}"]`);
    if (!card) {
      card = createDeviceCard(device);
      deviceList.appendChild(card);
    } else {
      updateDeviceCard(card, device);
    }
  });
}

function createDeviceCard(device) {
  const card = document.createElement('div');
  card.className = `device-card ${device.status}`;
  card.dataset.id = device.id;
  card.innerHTML = `
    <div class="device-pulse">
      <div class="device-pulse-inner"></div>
      <div class="device-pulse-ring"></div>
    </div>
    <div class="device-info">
      <div class="device-ip">${escapeHtml(device.ip)}</div>
      <div class="device-meta">ID: ${escapeHtml(device.id)} · ${formatTime(device.connectedAt)}</div>
    </div>
    <span class="device-status ${device.status}">${device.status}</span>
  `;
  return card;
}

function updateDeviceCard(card, device) {
  card.className = `device-card ${device.status}`;
  const statusEl = card.querySelector('.device-status');
  statusEl.className = `device-status ${device.status}`;
  statusEl.textContent = device.status;
}

// ─── File Upload ──────────────────────────────────────────────────────────────
uploadZone.addEventListener('click', () => fileInput.click());
uploadZone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') fileInput.click();
});
uploadZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  uploadZone.classList.add('drag-over');
});
uploadZone.addEventListener('dragleave', () => uploadZone.classList.remove('drag-over'));
uploadZone.addEventListener('drop', (e) => {
  e.preventDefault();
  uploadZone.classList.remove('drag-over');
  const file = e.dataTransfer.files[0];
  if (file) handleFile(file);
});
fileInput.addEventListener('change', () => {
  if (fileInput.files[0]) handleFile(fileInput.files[0]);
});

async function handleFile(file) {
  if (!file.type.startsWith('audio/')) {
    showToast('Please select an audio file', 'error');
    return;
  }

  uploadTitle.textContent = `Uploading ${file.name}…`;
  uploadHint.textContent = '';
  uploadProgress.style.display = '';
  uploadProgressBar.style.width = '0%';

  let prog = 0;
  const progInterval = setInterval(() => {
    prog = Math.min(prog + Math.random() * 15, 85);
    uploadProgressBar.style.width = prog + '%';
  }, 120);

  try {
    const formData = new FormData();
    formData.append('audio', file);
    const res = await fetch('/api/upload', { method: 'POST', body: formData });
    clearInterval(progInterval);
    if (!res.ok) throw new Error(`Upload failed: ${res.status}`);

    const data = await res.json();
    uploadProgressBar.style.width = '100%';
    await sleep(300);
    uploadProgress.style.display = 'none';

    uploadTitle.textContent = 'File queued';
    uploadHint.textContent = 'Upload more files to queue them';
    showToast(`${file.name} queued`, 'success');

  } catch (err) {
    clearInterval(progInterval);
    uploadProgress.style.display = 'none';
    uploadTitle.textContent = 'Drop audio file here';
    uploadHint.textContent = 'or click to browse — WAV, MP3, OGG supported';
    showToast(err.message, 'error');
  }
}

// ─── Playlist Rendering ───────────────────────────────────────────────────────
function handlePlaylistUpdate(newPlaylist, activeIndex) {
  playlist = newPlaylist;
  currentTrackIndex = activeIndex;
  renderPlaylist();
  updateStreamBtn();
}

function renderPlaylist() {
  if (playlist.length === 0) {
    playlistContainer.style.display = 'none';
    return;
  }
  
  playlistContainer.style.display = '';
  playlistList.innerHTML = '';
  
  playlist.forEach((track, i) => {
    const card = document.createElement('div');
    card.className = `track-card ${i === currentTrackIndex ? 'active' : ''}`;
    card.innerHTML = `
      <div class="track-art">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <circle cx="12" cy="12" r="10"/>
          <circle cx="12" cy="12" r="3"/>
          <path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>
        </svg>
      </div>
      <div class="track-info">
        <div class="track-name">${escapeHtml(track.name)}</div>
        <div class="track-size">${formatBytes(track.size)}</div>
      </div>
      <div class="track-color-wrapper">
        <input type="color" class="track-color-picker" value="${escapeHtml(track.color || '#7c6aff')}" title="Assign LED Color" />
      </div>
      <button class="track-remove" aria-label="Remove from queue">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <line x1="18" y1="6" x2="6" y2="18"/>
          <line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    `;
    
    // Click track to play it
    card.addEventListener('click', async () => {
      try {
        const res = await fetch('/api/play', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileId: track.fileId }),
        });
        if (!res.ok) throw new Error((await res.json()).error);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Handle color picker change event
    const colorPicker = card.querySelector('.track-color-picker');
    colorPicker.addEventListener('click', (e) => {
      e.stopPropagation(); // prevent clicking card when clicking picker
    });
    colorPicker.addEventListener('change', async (e) => {
      const selectedColor = e.target.value;
      try {
        const res = await fetch(`/api/playlist/${track.fileId}/color`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ color: selectedColor })
        });
        if (!res.ok) throw new Error((await res.json()).error);
        showToast(`LED color updated for ${track.name}`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Click remove button to delete track from queue
    const removeBtn = card.querySelector('.track-remove');
    removeBtn.addEventListener('click', async (e) => {
      e.stopPropagation(); // Prevent playing track on card click
      try {
        const res = await fetch(`/api/playlist/${track.fileId}`, {
          method: 'DELETE',
        });
        if (!res.ok) throw new Error((await res.json()).error);
        showToast(`Removed ${track.name} from queue`, 'info');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    
    playlistList.appendChild(card);
  });
}

// ─── Streaming ────────────────────────────────────────────────────────────────
function updateStreamBtn() {
  const ready = playlist.length > 0 && devices.length > 0 && !isStreaming;
  streamBtn.disabled = !ready;
  stopStreamBtn.disabled = !isStreaming;

  if (isStreaming) {
    streamBtnText.textContent = 'Now Streaming…';
    streamBtn.classList.add('streaming');
  } else {
    const n = devices.length;
    streamBtnText.textContent = n > 0
      ? `Stream to ${n} Device${n !== 1 ? 's' : ''}`
      : 'Stream to All Devices';
    streamBtn.classList.remove('streaming');
  }
}

streamBtn.addEventListener('click', async () => {
  if (playlist.length === 0 || isStreaming) return;

  isStreaming = true;
  updateStreamBtn();
  streamStatus.style.display = '';
  streamStatusFill.style.width = '40%';
  streamStatusText.textContent = 'Decoding audio…';

  try {
    const res = await fetch('/api/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Stream failed');

    streamStatusFill.style.width = '100%';
    streamStatusText.textContent = `Streaming to ${data.deviceCount} device${data.deviceCount !== 1 ? 's' : ''}…`;
    showToast(`Streaming to ${data.deviceCount} ESP32${data.deviceCount !== 1 ? 's' : ''}`, 'success');

    setTimeout(() => { streamStatus.style.display = 'none'; }, 2000);

  } catch (err) {
    isStreaming = false;
    streamStatus.style.display = 'none';
    updateStreamBtn();
    showToast(err.message, 'error');
  }
});

stopStreamBtn.addEventListener('click', async () => {
  try {
    const res = await fetch('/api/stop', { method: 'POST' });
    if (!res.ok) throw new Error((await res.json()).error);
    showToast('Streaming stopped', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// ─── Toast ────────────────────────────────────────────────────────────────────
function showToast(message, type = 'info', duration = 4000) {
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `<span class="toast-dot"></span><span>${escapeHtml(message)}</span>`;
  toastContainer.appendChild(toast);
  setTimeout(() => {
    toast.classList.add('out');
    toast.addEventListener('animationend', () => toast.remove());
  }, duration);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function formatMMSS(sec) {
  if (isNaN(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function formatBytes(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b/1024).toFixed(1)} KB`;
  return `${(b/1048576).toFixed(2)} MB`;
}
function formatTime(iso) {
  return new Date(iso).toLocaleTimeString([], { hour:'2-digit', minute:'2-digit', second:'2-digit' });
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─── Init ─────────────────────────────────────────────────────────────────────
connectWS();
