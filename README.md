# 🎵 ESP32 Audio Streamer

A high-fidelity, real-time wireless audio streaming platform that bridges a local Node.js media server and ESP32 hardware clients. The project features dynamic audio transcoding, low-latency TCP audio streaming, auto-discovery over UDP, visual status indicators, and a web dashboard for complete playback control.

```
📡 UDP Auto-Discovery  |  🔊 TCP Low-Latency Streaming  |  🎛️ Real-Time Volume & Seeking  |  ⚡ FFmpeg Transcoding
```

---

## ⚡ Quick Start (3 Steps)

Get up and running in minutes:

### 1. Configure & Flash ESP32
Open `src/main.cpp`, update your WiFi credentials, and flash your ESP32 using PlatformIO:
```cpp
const char* SSID     = "Your_WiFi_SSID";
const char* PASSWORD = "Your_WiFi_Password";
```
*PlatformIO command:* `pio run --target upload`

### 2. Install FFmpeg (Required for Transcoding)
Ensure `ffmpeg` is installed and added to your system's environment `PATH`:
* **macOS:** `brew install ffmpeg`
* **Windows (Scoop):** `scoop install ffmpeg` *(Or download manually from gyan.dev)*
* **Linux:** `sudo apt install ffmpeg`

### 3. Launch the Server
Go to the `web-app` directory, install dependencies, and start:
```bash
cd web-app
npm install
npm run dev
```
*Windows Shortcut:* Double-click `start.bat`.  
Open **[http://localhost:8080](http://localhost:8080)** in your browser!
<img width="1877" height="966" alt="image" src="https://github.com/user-attachments/assets/4ce67126-9ceb-471a-b5ce-a3995410215e" />

---

## 📐 System Architecture & Flow

The system employs a multi-protocol networking stack designed for zero-configuration setup:

```mermaid
sequenceDiagram
    autonumber
    participant ESP32 as ESP32 Hardware
    participant Server as Node.js Server
    participant UI as Web Dashboard

    Note over ESP32, Server: 📡 1. Auto-Discovery (UDP Port 5001)
    ESP32->>Server: UDP Broadcast "WHO_IS_HOST" (LED 13 Blinks)
    Server-->>ESP32: UDP Unicast "HOST_HERE"
    
    Note over ESP32, Server: 🔌 2. Connection (TCP Port 5000)
    ESP32->>Server: Connect TCP Socket (LED 13 turns SOLID)
    ESP32->>Server: Send IDENT:MAC_ADDRESS
    
    Note over UI, Server: 🎛️ 3. Control & Stream
    UI->>Server: Upload track & Click "Stream to All" (WebSockets)
    Server->>Server: Transcode file on-the-fly via FFmpeg
    Server->>ESP32: PLAY:<sampleRate>:<channels>:<bits>:<totalBytes>:<hexColor>\n
    Note right of ESP32: RGB LED lights up with track's custom color
    
    rect rgb(240, 240, 245)
        Note over ESP32, Server: 🔊 4. Audio Stream Loop
        Server->>ESP32: Raw PCM Audio Chunks (2048 bytes)
        ESP32->>ESP32: Write to I2S DMA → DAC Output
    end

    Note over UI, Server: ⏹️ 5. Stop / Scrub Seek
    UI->>Server: User stops or seeks track
    Server->>ESP32: Send "__STOP__" sequence (8 bytes)
    ESP32->>ESP32: Immediately stop I2S, turn off RGB, return to IDLE
```

---

## ✨ Key Features

* **Dynamic Audio Transcoding**: Real-time transcoding of WAV, MP3, OGG, and other audio formats into raw I2S-compatible PCM formats on-the-fly via `ffmpeg`.
* **Real-Time Volume Control**: The server processes volume levels on every outbound chunk to keep volume changes instantaneous.
* **Multi-Device Sync**: Persistent TCP socket connections stream audio to all connected ESP32 boards concurrently.
* **Visual Status Indicators**:
  * **RGB Color Sync**: Tracks define custom hex colors transmitted in the `PLAY` header to light up an RGB LED (GPIOs 27, 14, 12).
  * **Status LED (GPIO 13)**: Blinks during initial UDP discovery pings and glows solid when a TCP link is active.
* **Polished Web UI**: Drag-and-drop file uploader, dynamic queue, audio preview, progress bar seeking, and active device monitoring over WebSockets.

---

## 🔌 Hardware Wiring

| Component | Pin Function | ESP32 GPIO | Description |
| :--- | :--- | :---: | :--- |
| **I2S DAC** (e.g. MAX98357A) | **BCLK** (Bit Clock) | **GPIO 26** | Serial clock line for audio synchronization |
| **I2S DAC** | **LRC / WS** (L/R Clock) | **GPIO 25** | Left/Right channel selection line |
| **I2S DAC** | **DIN** (Data In) | **GPIO 22** | Serial data output to the DAC |
| **Status LED** | **Connection / Ping** | **GPIO 13** | Blinks on UDP discovery, glows solid when TCP is connected |
| **RGB LED** | **Red Channel** | **GPIO 27** | Track color rendering |
| **RGB LED** | **Green Channel** | **GPIO 14** | Track color rendering |
| **RGB LED** | **Blue Channel** | **GPIO 12** | Track color rendering |

> [!TIP]
> The RGB LED implementation supports both **Common Anode** and **Common Cathode** configurations. Toggle `isCommonAnode` in `src/main.cpp` to match your hardware.

---

## 🧠 Under-The-Hood Design (Zero-Crash State Machine)

To achieve absolute stability during rapid user interaction (like scrubbing or skipping tracks), the firmware and server handle critical edge cases:

1. **TCP Chunk Straddling (`stopTailBuf`)**:
   * *Problem:* The `__STOP__` cancel signal can be split across 2048-byte TCP read boundaries.
   * *Solution:* The ESP32 caches the final 7 bytes of the prior chunk in a sliding buffer (`stopTailBuf`). It scans across the boundary, ensuring 100% reliable abort detection.
2. **Transition Audio Leak Protection**:
   * *Problem:* Rapid scrubbing could cause the server to send raw PCM audio before the ESP32 had fully reset and processed the new track's header.
   * *Solution:* The server uses a temporary `transitioning` state flag that halts the audio broadcast loop during the 50ms setup window.
3. **Ghost Header Elimination**:
   * *Problem:* Slow ffmpeg decodes could trigger delayed `'end'` events or stale timers, injecting old track headers into active streams.
   * *Solution:* Every stream operation uses an incremented `currentDecodeId`. Delayed subprocesses or stale timers are automatically invalidated and blocked from sending packets.
