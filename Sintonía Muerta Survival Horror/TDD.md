# SINTONÍA MUERTA - Technical Design Document (TDD)

---

## 1. STACK / ENGINE SELECTION

### Chosen Stack: **Three.js (r160+) + Web Audio API + Web Speech API (fallback) + TypeScript (ES2022) + Vite**

| Requirement | Solution | Justification |
|-------------|----------|---------------|
| **60 FPS stable, low-level audio** | Web Audio API (AudioWorklet) | Native browser DSP, zero-copy ring buffer, worklet thread = no main-thread jitter |
| **Microphone exclusive ownership** | `AudioWorkletNode` + `MediaStreamAudioSource` | Single `AudioContext`, single `MediaStream`; worklet owns the buffer, fans out to RMS/VAD/STT |
| **STT streaming (low latency)** | **Web Speech API (chrome://flags#enable-speech-streaming)** + **fallback: Whisper.cpp WASM** | Web Speech = zero-install, ~300ms latency; Whisper.cpp WASM = offline, ~800ms, no network |
| **TTS streaming** | **Web Speech API (SpeechSynthesis)** + **fallback: Piper TTS WASM** | Native streaming utterance chunks; Piper = offline, phoneme-level streaming |
| **Render pipeline** | Three.js + custom **ShaderMaterial** (CRT, chromatic aberration, scanlines, noise) | GPU-driven post-FX, 1 draw call for fullscreen quad, instanced meshes for particles |
| **Object pooling** | Custom `Pool<T>` + `RingBuffer<Float32Array>` | Zero allocations/frame in hot paths |
| **State management** | **Finite State Machine (FSM)** with `HorrorDirector` as central authority | Deterministic, testable, serializable for blink-event persistence |
| **Build/Dev** | Vite + `vite-plugin-wasm` + `vite-plugin-top-level-await` | Instant HMR, WASM streaming compile, tree-shaking |

> **Why not Unity/Godot/Unreal?** Web Audio Worklet + Web Speech API gives **true zero-latency microphone ownership** without native bridge overhead. Browser is the only platform where "exclusive mic capture + streaming STT/TTS + CRT shader" runs identically on every OS with zero install.

---

## 2. HORROR STATE MACHINE

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           HORROR DIRECTOR FSM                                │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│   ┌──────────┐     calm (threat=0)      ┌──────────────┐                    │
│   │  IDLE    │ ──────────────────────▶ │  EXPLORATION │                    │
│   └──────────┘                          └──────┬───────┘                    │
│        ▲                                       │                            │
│        │        threat ≥ THRESH_INTERROGATE   │                            │
│        │        ┌──────────────────────────────┘                            │
│        │        ▼                                                           │
│        │   ┌───────────────┐     player speaks / timeout     ┌──────────┐  │
│        │   │ INTERROGATION │ ──────────────────────────────▶ │  JUMPSCARE│  │
│        │   │   (OPEN AIR)  │     threat ≥ THRESH_JUMPSCARE   └────┬─────┘  │
│        │   └───────┬───────┘                                    │        │
│        │           │  silence too long / contradiction          │        │
│        │           ▼                                            │        │
│        │   ┌───────────────┐                                    │        │
│        │   │  MINIGAME     │◀───────────────────────────────────┘        │
│        │   │  (TENSION)    │  minigame fail / success → threat ±Δ       │
│        │   └───────┬───────┘                                            │
│        │           │                                                    │
│        │           ▼                                                    │
│        │   ┌───────────────┐                                            │
│        └───│  BLACKOUT     │─── (persistent state saved)               │
│           │  (BLINK EVENT)│                                            │
│           └───────────────┘                                            │
│                                                                              │
└─────────────────────────────────────────────────────────────────────────────┘

THREAT LEVELS (0.0 – 1.0):
  0.0 – 0.25  : CALM         → Exploration, minimal audio reactivity
  0.25 – 0.50 : UNEASY       → Increased static, occasional fakeouts
  0.50 – 0.70 : INTERROGATE  → "Open Air" windows forced every 45-90s
  0.70 – 0.85 : HUNTING      → Jumpscare cooldowns halved, minigames faster
  0.85 – 1.00 : TERMINAL     → Relentless, blink event guaranteed < 5 min
```

**Transitions** are **one-way upward** unless a minigame succeeds (threat −0.15) or player survives interrogation without contradiction (threat −0.1). **Never drops below current tier floor**.

---

## 3. SINGLE MICROPHONE BUFFER ARCHITECTURE

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                         MICROPHONE EXCLUSIVE OWNERSHIP                        │
├──────────────────────────────────────────────────────────────────────────────┤
│                                                                               │
│   ┌─────────────┐    MediaStream      ┌──────────────────────┐               │
│   │  Hardware   │ ─────────────────▶ │  AudioContext        │               │
│   │   Microphone│                     │  (48kHz, mono)       │               │
│   └─────────────┘                     └──────────┬───────────┘               │
│                                                   │                           │
│                          ┌────────────────────────┼────────────────────────┐ │
│                          ▼                        ▼                        ▼ │
│                 ┌─────────────────┐      ┌─────────────────┐      ┌─────────────────┐
│                 │  AudioWorklet   │      │  AudioWorklet   │      │  AudioWorklet   │
│                 │   Node: RMS/    │      │   Node: VAD     │      │   Node: PCM     │
│                 │   FFT/PEAK      │      │   (WebRTC VAD)  │      │   Ring Buffer   │
│                 │   (128 frames)  │      │   (30ms frames) │      │   (48kHz, 2s)   │
│                 └────────┬────────┘      └────────┬────────┘      └────────┬────────┘
│                          │                        │                        │
│                          ▼                        ▼                        ▼
│                 ┌─────────────────┐      ┌─────────────────┐      ┌─────────────────┐
│                 │  HorrorDirector │      │DialogueAnomaly  │      │  STT Processor  │
│                 │  (threat calc)  │      │   Engine        │      │  (Web Speech /  │
│                 │                 │      │  (transcript)   │      │   Whisper WASM) │
│                 └─────────────────┘      └─────────────────┘      └─────────────────┘
│                                                                               │
│   KEY INVARIANT: ONE MediaStream → ONE AudioContext → ONE RingBuffer         │
│   All consumers READ ONLY from the ring buffer. Zero copies.                 │
│                                                                               │
└──────────────────────────────────────────────────────────────────────────────┘
```

**Ring Buffer Spec:**
- Sample rate: 48,000 Hz (browser native)
- Channels: 1 (mono)
- Capacity: 96,000 samples (2.0 seconds @ 48kHz)
- Format: `Float32Array` (Web Audio native)
- Write pointer: AudioWorklet `process()` callback
- Read pointers: Non-blocking `peek(offset, length)` for RMS/VAD/STT

---

## 4. THREAT THRESHOLD FORMULA

```
CALIBRATION (3 seconds @ startup):
  ambient_rms = mean(RMS(frame_i))  for i ∈ [0, 146]  // 147 frames @ 128 samples = 3.0s
  ambient_peak = max(|sample|)      for all samples in calibration
  noise_floor  = ambient_rms * 1.5  // safety margin
  clip_ceiling = 0.95               // hard limiter threshold

RUNTIME THRESHOLD (per frame):
  frame_rms = sqrt(mean(sample²))   // 128-sample frame
  frame_peak = max(|sample|)

  // Dynamic threshold adapts to sustained noise (wind, fan)
  adaptive_floor = lerp(noise_floor, frame_rms * 2.0, 0.001)  // slow attack

  // Threat contribution this frame
  Δthreat = 0
  if frame_peak > clip_ceiling:
      Δthreat += 0.08  // CLIPPING = immediate threat
  else if frame_rms > adaptive_floor * 3.0:
      Δthreat += 0.03  // LOUD SOUND
  else if frame_rms > adaptive_floor * 1.5:
      Δthreat += 0.008 // MODERATE

  // Decay (natural calm)
  threat = max(0, threat - 0.0004 * dt)  // -0.024/sec at 60fps

  // Interrogation window multiplier
  if state == INTERROGATION:
      Δthreat *= 2.5  // speaking during interrogation = severe
```

**Anti-Clipping Gate (in Worklet):**
```
output = input * gain
if abs(output) > 0.95:
    gain *= 0.999  // fast attack
else if gain < 1.0:
    gain *= 1.0001 // slow release
```

---

## 5. BLINK EVENT SCHEDULER (PERSISTENT)

```
next_blink = now + 1200s + random(-60s, +60s)  // 19-21 min
persist to localStorage: { next_blink, seed, desktop_state_hash }

On blink:
  1. Fade to black (300ms)
  2. Wait 800-1500ms (variable)
  3. Apply 1 subtle change:
     - Rotate a knob 3°
     - Change a sticky note text
     - Add/remove a coffee stain
     - Play a 200ms reversed whisper in ring buffer tail
  4. Fade in (400ms)
  5. Schedule next: now + 1200s + random(-60s, +60s)
```

---

## 6. VOICE MIMIC REGISTRY - ARCHETYPE PROFILES

```typescript
interface MimicProfile {
  id: string;
  name: string;           // "Midnight DJ", "Breaking News", "Streamer Rage", "ASMR Whisper"
  pitchShift: number;     // semitones: -12 to +12
  formantShift: number;   // -1.0 to +1.0
  bandpass: [number, number]; // [lowHz, highHz] e.g. [300, 3400] for radio
  bitcrush: number;       // 0-1 (sample rate reduction)
  compression: number;    // 0-1 (dynamic range crush)
  reverb: { decay: number; wet: number; };
  catchphrases: string[]; // injected at phrase boundaries
  speechRate: number;     // 0.5 - 2.0
  // User-injectable slot:
  customAudioPack?: AudioBuffer; // 48kHz mono, max 30s
}
```

**DSP Chain (per utterance):**
```
TTS Output → PitchShift → FormantShift → Bandpass → Bitcrush → Compressor → Reverb → Master
                              ↓
                       [Catchphrase Injector] (time-stretched to fit)
```

---

## 7. DIALOGUE ANOMALY ENGINE - STREAMING PIPELINE

```
User Speech (VAD segment)
       │
       ▼
┌──────────────────┐
│  Web Speech API  │  (continuous recognition, interimResults=true)
│  onresult:       │
│   - isFinal? → push to transcript buffer
│   - interim? → update live preview (UI only)
└────────┬─────────┘
         │ final segment
         ▼
┌──────────────────┐
│  Short Memory    │  (last 5 turns: {role, text, threat_at_time, keywords})
│  - Append turn   │
│  - Extract keywords (fear, lie, contradiction, calm)
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│  LLM / Rules     │  (streaming response)
│  - System prompt │   "You are the Ionospheric Anomaly. You know their fear."
│  - Context: last 5 turns + current threat level
│  - Output: token stream → sentence boundary detection
└────────┬─────────┘
         │ first sentence ready
         ▼
┌──────────────────┐
│  TTS Streaming   │  (SpeechSynthesisUtterance per sentence)
│  - onBoundary:   │    pipe to VoiceMimicRegistry DSP chain
│  - VoiceMimic    │    → AudioWorklet destination (speaker)
└──────────────────┘

LATENCY BUDGET:
  VAD segment end → first TTS audio: < 800ms (Web Speech) / < 1500ms (Whisper WASM)
  First sentence → speaker: < 150ms (DSP chain)
  TOTAL PERCIEVED: < 1s (Web Speech) / < 1.7s (offline)
```

---

## 8. MINIGAME SPECS (ALL TIME-BASED, AUDIO-REACTIVE)

| Minigame | Core Mechanic | Audio Pressure | Fail → Threat | Success → Threat |
|----------|---------------|----------------|---------------|------------------|
| **Dial Alignment** | Rotate knob to match target frequency (visual + audio beat) | Static volume ∝ threat; wrong dir = screech | +0.12 | -0.10 |
| **Morse/Relay** | Tap key in rhythm (3-5 symbols) before power drops | Beat drifts with threat; miss = zap sound | +0.15 | -0.12 |
| **Demagnetization** | Hold discharge button; strobe lies (visual) | Capacitor whine pitch = charge; release early = arc | +0.10 | -0.08 |
| **Buffer Purge** | Swipe/click corrupt packets before speaker saturates | Packet rate ∝ threat; saturation = deafening blast | +0.18 | -0.15 |

All minigames: **60 FPS deterministic**, **object pooled**, **zero allocations**.

---

## 9. JUMPSCARE ENGINE - VARIANTS & POOLING

```typescript
interface JumpscareVariant {
  id: string;
  weight: number;        // probability weight
  visual: {
    type: 'screen_flash' | 'model_lunge' | 'crt_glitch' | 'object_drop' | 'fakeout';
    duration: number;    // ms
    intensity: number;   // 0-1
  };
  audio: {
    type: 'stinger' | 'silence_then_bang' | 'reversed_whisper' | 'static_burst';
    volume: number;      // 0-1 (master)
  };
  cooldown: number;      // ms before this variant can repeat
}
```

**Pool:** 16 pre-warmed `AudioBufferSourceNode` + 16 Three.js `Mesh` (instanced).
**Trigger:** `HorrorDirector.requestJumpscare(minThreat, context)`

---

## 10. PERFORMANCE BUDGETS (60 FPS = 16.67ms/frame)

| System | Budget | Notes |
|--------|--------|-------|
| Audio Worklet (RMS/FFT/VAD) | 0.3ms | 128 frames, SIMD-ready |
| Ring Buffer read (3 consumers) | 0.1ms | memcpy only |
| HorrorDirector FSM | 0.05ms | pure logic |
| Minigame update (active only) | 0.5ms | simple math |
| Three.js render (scene + post-FX) | 4.0ms | 1 draw call post-FX, instanced particles |
| CRT Shader (fullscreen quad) | 1.2ms | 8 texture samples |
| Chromatic Aberration | 0.4ms | 3 samples |
| UI / Text / Debug | 0.5ms | |
| **TOTAL** | **~7.0ms** | **42% headroom** |

**Auto-degrade:** If frame > 14ms for 5 frames → reduce particle count, disable chromatic aberration, lower CRT resolution.

---

## 11. FOLDER TREE

```
sintonia-muerta/
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts
├── public/
│   ├── assets/
│   │   ├── audio/
│   │   │   ├── stingers/           # .ogg (preloaded)
│   │   │   ├── ambient/            # .ogg loops
│   │   │   ├── mimic-packs/        # user-injectable .wav/.ogg
│   │   │   └── tts-fallback/       # Piper phonemes (optional)
│   │   ├── shaders/
│   │   │   ├── crt.wgsl
│   │   │   ├── chromatic-abberation.wgsl
│   │   │   ├── scanlines.wgsl
│   │   │   └── noise.wgsl
│   │   ├── models/
│   │   │   ├── radio-station.glb
│   │   │   └── jumpscare-entities.glb
│   │   └── textures/
│   │       ├── crt-phosphor.png
│   │       ├── noise.png
│   │       └── static-atlas.png
│   └── wasm/
│       ├── whisper.wasm
│       └── piper.wasm
├── src/
│   ├── main.ts                     # Entry point, Vite HMR
│   ├── core/
│   │   ├── Engine.ts               # Game loop, resize, FPS monitor
│   │   ├── Pool.ts                 # Generic object pool
│   │   ├── RingBuffer.ts           # Lock-free Float32Array ring buffer
│   │   ├── FSM.ts                  # Finite state machine base
│   │   └── Scheduler.ts            # Timed events, persistence
│   ├── audio/
│   │   ├── MicDSPManager.ts        # EXCLUSIVE mic owner, worklet, calibration
│   │   ├── VoiceMimicRegistry.ts   # Archetype profiles, DSP chain
│   │   ├── AudioWorkletProcessor.ts # RMS/FFT/VAD/PCM ring buffer (compiled to .js)
│   │   ├── STTProcessor.ts         # Web Speech + Whisper WASM fallback
│   │   ├── TTSProcessor.ts         # SpeechSynthesis + Piper WASM fallback
│   │   └── AudioAssetManager.ts    # Pooling, streaming, master bus
│   ├── horror/
│   │   ├── HorrorDirector.ts       # FSM, threat, cooldowns, fakeouts
│   │   ├── JumpscareEngine.ts      # Variants, pooling, triggering
│   │   ├── MinigameManager.ts      # 4 minigames, unified interface
│   │   ├── BlinkEventScheduler.ts  # ~20min persistent blackout
│   │   └── DialogueAnomalyEngine.ts # STT→Memory→LLM→TTS→Mimic pipeline
│   ├── render/
│   │   ├── SceneManager.ts         # Three.js scene, camera, models
│   │   ├── PostFX.ts               # CRT, chromatic aberration, scanlines, noise
│   │   ├── CRTShader.ts            # ShaderMaterial + uniforms
│   │   └── ParticleSystem.ts       # Instanced sparks, dust, static
│   ├── ui/
│   │   ├── HUD.ts                  # Frequency dial, threat meter, minigame overlay
│   │   ├── CalibrationOverlay.ts   # 3s startup calibration UI
│   │   └── DialogueLog.ts          # Transcript display
│   ├── fallback/
│   │   ├── TelemetryAndFallback.ts # No-mic, no-net, hold-key modes
│   │   └── HoldKeyInput.ts         # Spacebar = "I'm speaking" containment
│   └── workers/
│       ├── audio-worklet.ts        # Compiled to separate .js for worklet
│       └── whisper-worker.ts       # Off-main-thread Whisper inference
├── shaders/                        # Source .wgsl/.glsl (built to public/assets/shaders)
│   ├── crt.wgsl
│   ├── chromatic-aberration.wgsl
│   ├── scanlines.wgsl
│   └── noise.wgsl
└── tests/
    ├── audio-dsp.test.ts
    ├── threat-formula.test.ts
    ├── fsm.test.ts
    └── ring-buffer.test.ts
```

---

## 12. AUDIT CHECKLIST (PRE-COMMIT)

| Category | Check | Mitigation |
|----------|-------|------------|
| **Audio Latency** | Worklet → main thread < 2ms | `postMessage` with `transfer` for Float32Array |
| **STT Latency** | Web Speech interim → final < 500ms | `continuous: true, interimResults: true` |
| **TTS Latency** | First chunk → speaker < 150ms | `SpeechSynthesisUtterance` per sentence, pre-warmed voices |
| **Memory Leaks** | Pool exhaustion | `Pool.grow()` capped at 2× max observed; `WeakRef` cleanup |
| **Audio Clicks** | Buffer underrun | Worklet `process()` always outputs silence if starved |
| **Echo/Feedback** | Mic hears speakers | Worklet **adaptive noise gate** + 20ms delay line cancellation |
| **Clipping** | Sudden loud input | Worklet **soft knee limiter** (attack 0.5ms, release 100ms) |
| **STT Failure** | No network / mic denied | Fallback: energy/duration heuristic → ambiguous signal response |
| **TTS Failure** | Voice unavailable | Fallback: Piper WASM → Web Speech → text-only + substinger |
| **Blink Persistence** | Tab close / refresh | `localStorage` + `sessionStorage` dual write; verify on load |
| **FPS Drop** | Heavy scene | Auto-degrade: particle count → 0, CRT res → 50%, chromatic → off |
| **WASM Load** | Whisper/Piper > 50MB | Lazy-load on first STT/TTS demand; show "Loading neural core..." |

---

**END OF TDD** — Proceeding to implementation.