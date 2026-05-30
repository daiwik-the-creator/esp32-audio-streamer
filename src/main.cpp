/**
 * ESP32 Audio Streamer — Firmware
 *
 * Flow:
 *  1. Connect to WiFi
 *  2. UDP broadcast "WHO_IS_HOST" → receive "HOST_HERE" → get host IP
 *  3. Connect TCP to host:5000
 *  4. Wait for PLAY header:  PLAY:<sampleRate>:<channels>:<bits>:<totalBytes>\n
 *  5. Configure I2S with received params
 *  6. Read PCM bytes from TCP → write to I2S DMA → DAC → speaker
 *  7. When done, return to IDLE and wait for next PLAY
 *
 * I2S Wiring (adjust pins below as needed):
 *   BCLK → GPIO 26
 *   LRC  → GPIO 25
 *   DIN  → GPIO 22
 */

#include <WiFi.h>
#include <WiFiUdp.h>
#include "driver/i2s.h"

// ─── WiFi ─────────────────────────────────────────────────────────────────────
const char* SSID     = "iPhonex";
const char* PASSWORD = "andioops";

// ─── Ports ────────────────────────────────────────────────────────────────────
const uint16_t UDP_PORT = 5001;
const uint16_t TCP_PORT = 5000;

// ─── I2S Pins ─────────────────────────────────────────────────────────────────
#define I2S_BCLK_PIN  26
#define I2S_LRC_PIN   25
#define I2S_DIN_PIN   22

// ─── RGB LED Config ───────────────────────────────────────────────────────────
#define RED_PIN   27
#define GREEN_PIN 14
#define BLUE_PIN  12

#define CONN_LED_PIN 13

#define RED_CHANNEL   0
#define GREEN_CHANNEL 1
#define BLUE_CHANNEL  2

#define PWM_FREQ      5000
#define PWM_RES       8  // 8-bit resolution (0-255)

// Set to true if Common Anode (+3.3V common), false if Common Cathode (GND common)
bool isCommonAnode = true; 

void setLEDColor(uint8_t r, uint8_t g, uint8_t b) {
  if (isCommonAnode) {
    ledcWrite(RED_CHANNEL, 255 - r);
    ledcWrite(GREEN_CHANNEL, 255 - g);
    ledcWrite(BLUE_CHANNEL, 255 - b);
  } else {
    ledcWrite(RED_CHANNEL, r);
    ledcWrite(GREEN_CHANNEL, g);
    ledcWrite(BLUE_CHANNEL, b);
  }
}

void initLEDs() {
  ledcSetup(RED_CHANNEL, PWM_FREQ, PWM_RES);
  ledcSetup(GREEN_CHANNEL, PWM_FREQ, PWM_RES);
  ledcSetup(BLUE_CHANNEL, PWM_FREQ, PWM_RES);

  ledcAttachPin(RED_PIN, RED_CHANNEL);
  ledcAttachPin(GREEN_PIN, GREEN_CHANNEL);
  ledcAttachPin(BLUE_PIN, BLUE_CHANNEL);

  // Turn off initially
  setLEDColor(0, 0, 0);
}

// ─── I2S defaults (overridden by PLAY header) ─────────────────────────────────
#define DEFAULT_SAMPLE_RATE  44100
#define DEFAULT_CHANNELS     1       // 1 = mono, 2 = stereo
#define DEFAULT_BITS         16

// ─── Globals ──────────────────────────────────────────────────────────────────
WiFiUDP    udp;
WiFiClient client;
IPAddress  hostIP;

// State machine
enum class State { IDLE, READING_HEADER, PLAYING };
State state = State::IDLE;

String   headerBuf = "";
uint32_t totalBytes     = 0;
String   currentColorHex = "FFFFFF";
uint32_t receivedBytes  = 0;
uint32_t currentRate    = DEFAULT_SAMPLE_RATE;
uint8_t  currentCh      = DEFAULT_CHANNELS;
uint8_t  currentBits    = DEFAULT_BITS;

bool i2sInstalled = false;

// PCM receive buffer
static uint8_t pcmBuf[2048];
static uint8_t carryBuf[2048];
static int carryLen = 0;
static uint8_t stopTailBuf[7];
static int stopTailLen = 0;

// ─── I2S ──────────────────────────────────────────────────────────────────────
void i2sInit(uint32_t sampleRate, uint8_t channels, uint8_t bits) {
  if (i2sInstalled) {
    i2s_driver_uninstall(I2S_NUM_0);
    i2sInstalled = false;
  }

  i2s_config_t cfg = {
    .mode                 = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX),
    .sample_rate          = sampleRate,
    .bits_per_sample      = (i2s_bits_per_sample_t)bits,
    .channel_format       = (channels == 2)
                              ? I2S_CHANNEL_FMT_RIGHT_LEFT
                              : I2S_CHANNEL_FMT_ONLY_LEFT,
    .communication_format = I2S_COMM_FORMAT_STAND_I2S,
    .intr_alloc_flags     = ESP_INTR_FLAG_LEVEL1,
    .dma_buf_count        = 8,
    .dma_buf_len          = 1024,
    .use_apll             = false,
    .tx_desc_auto_clear   = true,
    .fixed_mclk           = 0,
  };

  i2s_pin_config_t pins = {
    .bck_io_num   = I2S_BCLK_PIN,
    .ws_io_num    = I2S_LRC_PIN,
    .data_out_num = I2S_DIN_PIN,
    .data_in_num  = I2S_PIN_NO_CHANGE,
  };

  esp_err_t err = i2s_driver_install(I2S_NUM_0, &cfg, 0, NULL);
  if (err != ESP_OK) {
    Serial.printf("[I2S] Install failed: %d\n", err);
    return;
  }

  err = i2s_set_pin(I2S_NUM_0, &pins);
  if (err != ESP_OK) {
    Serial.printf("[I2S] Pin config failed: %d\n", err);
    return;
  }

  i2s_zero_dma_buffer(I2S_NUM_0);
  i2sInstalled = true;

  Serial.printf("[I2S] Ready: %u Hz / %u ch / %u bit\n", sampleRate, channels, bits);
}

// ─── UDP Discovery ────────────────────────────────────────────────────────────
bool discoverHost() {
  udp.begin(UDP_PORT);

  Serial.println("[UDP] Broadcasting WHO_IS_HOST...");
  
  // Blink connection LED on GPIO 13 to indicate ping transmission
  digitalWrite(CONN_LED_PIN, HIGH);
  udp.beginPacket("255.255.255.255", UDP_PORT);
  udp.print("WHO_IS_HOST");
  udp.endPacket();
  delay(150);
  digitalWrite(CONN_LED_PIN, LOW);

  unsigned long start = millis();
  while (millis() - start < 5000) {
    int sz = udp.parsePacket();
    if (sz) {
      char buf[64];
      int len = udp.read(buf, sizeof(buf) - 1);
      buf[len] = '\0';
      if (strcmp(buf, "HOST_HERE") == 0) {
        hostIP = udp.remoteIP();
        Serial.print("[UDP] Host found: ");
        Serial.println(hostIP);
        udp.stop();
        return true;
      }
    }
    delay(10);
  }

  udp.stop();
  Serial.println("[UDP] Host not found");
  return false;
}

// ─── TCP Reconnect ────────────────────────────────────────────────────────────
void reconnect() {
  Serial.println("[TCP] Attempting reconnect...");
  setLEDColor(0, 0, 0); // Reset LED to off when disconnected
  digitalWrite(CONN_LED_PIN, LOW); // Turn off connection LED when disconnected
  client.stop();
  delay(100);

  bool connected = false;
  if (hostIP != (uint32_t)0) {
    connected = client.connect(hostIP, TCP_PORT);
  }
  
  if (!connected) {
    if (!discoverHost()) return;
    connected = client.connect(hostIP, TCP_PORT);
  }

  if (connected) {
    Serial.println("[TCP] Reconnected");
    digitalWrite(CONN_LED_PIN, HIGH); // Turn on connection LED
    // Send unique identifier (MAC address)
    String mac = WiFi.macAddress();
    client.printf("IDENT:%s\n", mac.c_str());
    Serial.printf("[TCP] Sent identifier: %s\n", mac.c_str());
    state      = State::IDLE;
    headerBuf  = "";
    receivedBytes = 0;
    stopTailLen = 0;
  } else {
    Serial.println("[TCP] Reconnect failed");
  }
}

// ─── Header Parser ────────────────────────────────────────────────────────────
// Format: PLAY:<sampleRate>:<channels>:<bits>:<totalBytes>:<hexColor>
bool parsePlayHeader(const String& header) {
  int playIdx = header.indexOf("PLAY:");
  if (playIdx < 0) return false;

  String rest = header.substring(playIdx + 5);
  
  // Split rest by ':'
  int firstColon = rest.indexOf(':');
  if (firstColon < 0) return false;
  currentRate = rest.substring(0, firstColon).toInt();

  int secondColon = rest.indexOf(':', firstColon + 1);
  if (secondColon < 0) return false;
  currentCh = rest.substring(firstColon + 1, secondColon).toInt();

  int thirdColon = rest.indexOf(':', secondColon + 1);
  if (thirdColon < 0) {
    // Legacy format: PLAY:<sampleRate>:<channels>:<bits>
    currentBits = rest.substring(secondColon + 1).toInt();
    totalBytes = 0; // no limit
    currentColorHex = "FFFFFF";
  } else {
    currentBits = rest.substring(secondColon + 1, thirdColon).toInt();
    
    int fourthColon = rest.indexOf(':', thirdColon + 1);
    if (fourthColon < 0) {
      // 4-parameter format: PLAY:<sampleRate>:<channels>:<bits>:<totalBytes>
      totalBytes = rest.substring(thirdColon + 1).toInt();
      currentColorHex = "FFFFFF";
    } else {
      // 5-parameter format: PLAY:<sampleRate>:<channels>:<bits>:<totalBytes>:<hexColor>
      totalBytes = rest.substring(thirdColon + 1, fourthColon).toInt();
      currentColorHex = rest.substring(fourthColon + 1);
      currentColorHex.trim();
    }
  }

  Serial.printf("[PLAY] %u Hz / %u ch / %u bit / TotalBytes=%u / Color=%s\n", 
                currentRate, currentCh, currentBits, totalBytes, currentColorHex.c_str());

  // Apply color to RGB LED
  if (currentColorHex.length() == 6) {
    long rgb = strtol(currentColorHex.c_str(), NULL, 16);
    uint8_t r = (rgb >> 16) & 0xFF;
    uint8_t g = (rgb >> 8) & 0xFF;
    uint8_t b = rgb & 0xFF;
    setLEDColor(r, g, b);
  } else {
    setLEDColor(255, 255, 255); // Default to white
  }

  return (currentRate > 0 && currentCh > 0 && currentBits > 0);
}

// ─── Setup ────────────────────────────────────────────────────────────────────
void setup() {
  Serial.begin(115200);
  Serial.println("\n[ESP32] Audio Streamer starting...");

  initLEDs(); // Initialize RGB LED module pins & PWM setup
  
  // Initialize connection LED pin
  pinMode(CONN_LED_PIN, OUTPUT);
  digitalWrite(CONN_LED_PIN, LOW);

  // Connect WiFi
  WiFi.begin(SSID, PASSWORD);
  Serial.print("[WiFi] Connecting");
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }
  Serial.println();
  Serial.print("[WiFi] Connected: ");
  Serial.println(WiFi.localIP());

  // Discover host and connect TCP
  if (!discoverHost()) {
    Serial.println("[ESP32] No host found — will retry in loop");
    return;
  }

  if (client.connect(hostIP, TCP_PORT)) {
    Serial.println("[TCP] Connected to host");
    digitalWrite(CONN_LED_PIN, HIGH); // Turn on connection LED
    // Send unique identifier (MAC address)
    String mac = WiFi.macAddress();
    client.printf("IDENT:%s\n", mac.c_str());
    Serial.printf("[TCP] Sent identifier: %s\n", mac.c_str());
  } else {
    Serial.println("[TCP] Failed to connect");
    digitalWrite(CONN_LED_PIN, LOW); // Ensure connection LED is off
  }
}

// ─── Loop ─────────────────────────────────────────────────────────────────────
void loop() {
  // Reconnect if dropped
  if (!client.connected()) {
    Serial.println("[TCP] Disconnected");
    reconnect();
    return;
  }

  // Send keep-alive PING every 1000ms
  static unsigned long lastPing = 0;
  if (millis() - lastPing > 1000) {
    client.print("PING\n");
    lastPing = millis();
  }

  switch (state) {

    // ── IDLE: wait for a PLAY header line
    case State::IDLE: {
      if (carryLen > 0) {
        int nlIdx = -1;
        for (int i = 0; i < carryLen; i++) {
          if (carryBuf[i] == '\n') {
            nlIdx = i;
            break;
          }
        }
        
        if (nlIdx >= 0) {
          String line = headerBuf;
          for (int i = 0; i < nlIdx; i++) {
            line += (char)carryBuf[i];
          }
          line.trim();
          headerBuf = "";
          
          if (line.length() > 0) {
            if (parsePlayHeader(line)) {
              i2sInit(currentRate, currentCh, currentBits);
              receivedBytes = 0;
              stopTailLen = 0;
              state = State::PLAYING;
              
              int leftover = carryLen - (nlIdx + 1);
              if (leftover > 0) {
                if (totalBytes > 0 && leftover > totalBytes) {
                  leftover = totalBytes;
                }
                size_t written = 0;
                i2s_write(I2S_NUM_0, carryBuf + nlIdx + 1, leftover, &written, portMAX_DELAY);
                receivedBytes += leftover;
              }
              carryLen = 0;
              break;
            } else {
              Serial.print("[TCP] Unknown command: ");
              Serial.println(line);
              carryLen = 0;
            }
          } else {
             int leftover = carryLen - (nlIdx + 1);
             memmove(carryBuf, carryBuf + nlIdx + 1, leftover);
             carryLen = leftover;
          }
          break; // Re-evaluate state
        } else {
          for (int i = 0; i < carryLen; i++) {
            headerBuf += (char)carryBuf[i];
            if (headerBuf.length() > 128) headerBuf = "";
          }
          carryLen = 0;
        }
      }

      while (client.available()) {
        char c = (char)client.read();
        if (c == '\n') {
          headerBuf.trim();
          if (headerBuf.length() > 0) {
            if (parsePlayHeader(headerBuf)) {
              i2sInit(currentRate, currentCh, currentBits);
              receivedBytes = 0;
              headerBuf = "";
              stopTailLen = 0;
              state = State::PLAYING;
              break; // Exit while loop — PLAYING state handles the PCM bytes
            } else {
              Serial.print("[TCP] Unknown command: ");
              Serial.println(headerBuf);
            }
          }
          headerBuf = "";
        } else if (c != '\r') {
          headerBuf += c;
          if (headerBuf.endsWith("__STOP__")) {
            headerBuf = ""; // Reset buffer if we receive stray abort command in IDLE
          } else if (headerBuf.length() > 128) {
            headerBuf = ""; // overflow guard
          }
        }
      }
      break;
    }

    // ── PLAYING: stream PCM bytes to I2S
    case State::PLAYING: {
      int avail = client.available();
      if (avail > 0) {
        int toRead = min(avail, (int)sizeof(pcmBuf));
        // Constrain reading to exact song byte bounds
        if (totalBytes > 0 && receivedBytes + toRead > totalBytes) {
          toRead = totalBytes - receivedBytes;
        }
        int n = client.read(pcmBuf, toRead);
        if (n > 0) {
          int stopIdx = -999;
          int searchLen = stopTailLen + n;
          
          for (int i = 0; i <= searchLen - 8; i++) {
            bool match = true;
            for (int j = 0; j < 8; j++) {
              uint8_t c = (i + j < stopTailLen) ? stopTailBuf[i + j] : pcmBuf[i + j - stopTailLen];
              if (c != "__STOP__"[j]) {
                match = false;
                break;
              }
            }
            if (match) {
              stopIdx = i - stopTailLen;
              break;
            }
          }

          if (stopIdx != -999) {
            Serial.println("[PLAY] Abort sequence received, returning to IDLE");
            // Write valid PCM data before __STOP__
            if (stopIdx > 0) {
              size_t written = 0;
              i2s_write(I2S_NUM_0, pcmBuf, stopIdx, &written, portMAX_DELAY);
              receivedBytes += stopIdx;
            }
            // Preserve data after __STOP__ using carryBuf so binary \0 doesn't truncate
            carryLen = 0;
            int afterStopIdx = stopIdx + 8;
            for (int i = afterStopIdx; i < n; i++) {
              carryBuf[carryLen++] = pcmBuf[i];
            }
            setLEDColor(0, 0, 0); // Shut off RGB LED
            state = State::IDLE;
            headerBuf = "";
            stopTailLen = 0;
            break;
          }

          size_t written = 0;
          i2s_write(I2S_NUM_0, pcmBuf, n, &written, portMAX_DELAY);
          receivedBytes += n;
          
          // Update stopTailBuf for the next chunk
          for (int i = 0; i < n; i++) {
            if (stopTailLen < 7) {
              stopTailBuf[stopTailLen++] = pcmBuf[i];
            } else {
              memmove(stopTailBuf, stopTailBuf + 1, 6);
              stopTailBuf[6] = pcmBuf[i];
            }
          }
        }
        
        // Turn off LED and transition back to IDLE upon complete playback
        if (totalBytes > 0 && receivedBytes >= totalBytes) {
          Serial.println("[PLAY] Song complete, returning to IDLE");
          setLEDColor(0, 0, 0); // Shut off RGB LED
          state = State::IDLE;
          headerBuf = "";
        }
      }
      break;
    }

    default:
      state = State::IDLE;
      break;
  }
}