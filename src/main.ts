import { Engine, EngineConfig, DegradeLevel } from './core/Engine.js';
import { MicDSPManager } from './audio/MicDSPManager.js';
import { VoiceMimicRegistry, MimicProfile } from './audio/VoiceMimicRegistry.js';
import { DialogueAnomalyEngine, DialogueConfig } from './audio/DialogueAnomalyEngine.js';
import { HorrorDirector, HorrorDirectorConfig, HorrorState } from './core/HorrorDirector.js';
import { JumpscareEngine, JumpscareConfig } from './horror/JumpscareEngine.js';
import { MinigameManager, MinigameConfig } from './horror/MinigameManager.js';
import { BlinkEventScheduler, BlinkEventConfig, BlackoutState } from './core/BlinkEventScheduler.js';
import { TelemetryAndFallback, TelemetryConfig, FallbackConfig, FallbackState, PerformanceMetrics } from './core/TelemetryAndFallback.js';

const CRT_VERTEX_SHADER = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const CRT_FRAGMENT_SHADER = `
  uniform float time;
  uniform float scanlineOpacity;
  uniform float vignetteStrength;
  uniform float noiseOpacity;
  uniform float crtCurve;
  uniform float chromaticOffset;
  uniform vec2 resolution;
  uniform sampler2D tDiffuse;

  varying vec2 vUv;

  float rand(vec2 co) {
    return fract(sin(dot(co.xy, vec2(12.9898, 78.233))) * 43758.5453);
  }

  vec3 applyCRTCurve(vec2 uv, float curve) {
    vec2 center = vec2(0.5);
    vec2 dir = uv - center;
    float dist = length(dir);
    float factor = 1.0 + curve * dist * dist;
    return vec3(center + dir * factor, 0.0);
  }

  vec3 applyChromaticAberration(vec2 uv, float offset, sampler2D tex) {
    float px = offset / resolution.x;
    float r = texture2D(tex, uv + vec2(px, 0.0)).r;
    float g = texture2D(tex, uv).g;
    float b = texture2D(tex, uv - vec2(px, 0.0)).b;
    return vec3(r, g, b);
  }

  void main() {
    vec2 uv = vUv;

    uv = applyCRTCurve(uv, crtCurve).xy;

    vec3 color = applyChromaticAberration(uv, chromaticOffset, tDiffuse);

    float scanline = sin(uv.y * resolution.y * 0.5 + time * 10.0) * scanlineOpacity;
    color -= vec3(scanline);

    float vignette = 1.0 - length(uv - 0.5) * vignetteStrength * 2.0;
    color *= vignette;

    float noise = rand(uv * 1000.0 + time * 10.0) * noiseOpacity;
    color += vec3(noise);

    gl_FragColor = vec4(color, 1.0);
  }
`;

const SCANLINE_VERTEX_SHADER = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SCANLINE_FRAGMENT_SHADER = `
  uniform float time;
  uniform float intensity;
  uniform float speed;
  uniform vec2 resolution;
  varying vec2 vUv;

  void main() {
    float line = sin(vUv.y * resolution.y + time * speed) * intensity;
    gl_FragColor = vec4(vec3(line * 0.1), 1.0);
  }
`;

interface GameComponents {
  engine: Engine;
  micDSP: MicDSPManager;
  mimicRegistry: VoiceMimicRegistry;
  dialogueEngine: DialogueAnomalyEngine;
  horrorDirector: HorrorDirector;
  jumpscareEngine: JumpscareEngine;
  minigameManager: MinigameManager;
  blinkScheduler: BlinkEventScheduler;
  telemetry: TelemetryAndFallback;
}

let gameComponents: GameComponents | null = null;
let animationFrameId: number | null = null;
let lastTime = 0;

async function initGame(): Promise<void> {
  console.log('[SINTONÍA MUERTA] Initializing...');

  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
  if (!canvas) {
    throw new Error('Game canvas not found');
  }

  const engine = new Engine({
    targetFPS: 60,
    maxFrameTime: 33.33,
    degradeThresholds: {
      level1: { fps: 45, frameTime: 22 },
      level2: { fps: 35, frameTime: 28 },
      level3: { fps: 25, frameTime: 40 },
    },
    onDegrade: (level: DegradeLevel) => {
      console.log(`[Engine] Degrade level: ${level}`);
      if (gameComponents) {
        gameComponents.telemetry.setDegradeLevel(level);
      }
    },
  });

  const telemetry = new TelemetryAndFallback(
    { enabled: true },
    {
      noMicMode: false,
      noNetMode: false,
      holdKeyMode: false,
      holdKeyCode: 'KeyH',
    }
  );

  telemetry.onMetricsUpdateCallback((metrics) => {
    updateTelemetryHUD(metrics);
  });

  telemetry.onFallbackChangeCallback((state) => {
    updateFallbackHUD(state);
  });

  telemetry.onWarningCallback((warnings) => {
    console.warn('[Telemetry] Warnings:', warnings);
  });

  telemetry.onCriticalCallback((critical) => {
    console.error('[Telemetry] Critical:', critical);
  });

  telemetry.start();

  const micDSP = new MicDSPManager({
    fftSize: 2048,
    smoothingTimeConstant: 0.8,
    minDecibels: -100,
    maxDecibels: -10,
    calibrationDuration: 3000,
    vadThreshold: 0.02,
    vadHangoverFrames: 10,
    ringBufferSize: 48000 * 5,
    clippingThreshold: 0.95,
    clippingWindowFrames: 5,
  });

  await micDSP.initialize();

  const mimicRegistry = new VoiceMimicRegistry();

  const dialogueEngine = new DialogueAnomalyEngine({
    sttEngine: 'web',
    ttsEngine: 'web',
    llmEndpoint: 'http://localhost:11434/api/generate',
    llmModel: 'llama3.2:3b',
    systemPrompt: `You are a malevolent entity speaking through a haunted radio.
    Your responses are brief, cryptic, and unsettling. You know the player's fears.
    Speak in fragments. Use radio static metaphors. Never break character.`,
    maxHistory: 6,
    summaryInterval: 3,
    temperature: 0.8,
    maxTokens: 150,
  }, mimicRegistry);

  await dialogueEngine.initialize();

  const horrorDirector = new HorrorDirector({
    initialState: 'IDLE',
    threatDecayRates: {
      IDLE: 0.001,
      EXPLORATION: 0.0005,
      INTERROGATION: -0.002,
      JUMPSCARE: 0.01,
      MINIGAME: -0.001,
      BLACKOUT: -0.005,
    },
    threatThresholds: {
      idleToExploration: 0.15,
      explorationToInterrogation: 0.4,
      interrogationToJumpscare: 0.7,
      jumpscareToMinigame: 0.85,
      minigameToExploration: 0.3,
      blackoutTrigger: 0.6,
    },
    calibrationDuration: 3000,
    adaptiveFloorPercentile: 0.15,
    clippingPenalty: 0.15,
    eventCooldowns: {
      jumpscare: 45000,
      minigame: 60000,
      blackout: 20 * 60 * 1000,
      fakeout: 15000,
      interrogation: 90000,
    },
  }, micDSP);

  horrorDirector.onStateChange((from, to) => {
    console.log(`[HorrorDirector] State: ${from} -> ${to}`);
    updateStateHUD(to);
  });

  horrorDirector.onThreatUpdate((threat) => {
    updateThreatHUD(threat);
  });

  horrorDirector.onEvent((event) => {
    handleHorrorEvent(event);
  });

  const jumpscareEngine = new JumpscareEngine({
    container: document.body,
    masterGain: micDSP.getAudioContext()?.createGain() || new AudioContext().createGain(),
    triggerChance: 0.3,
    cooldowns: {
      visual_flash: 5000,
      audio_scream: 10000,
      ui_corruption: 8000,
      fullscreen_entity: 30000,
      mic_feedback: 15000,
      desktop_glitch: 20000,
      fake_crash: 60000,
      audio_cut: 12000,
    },
    intensityScaling: true,
  });

  const minigameManager = new MinigameManager({
    container: document.getElementById('minigame-overlay') || document.body,
    audioContext: micDSP.getAudioContext() || new AudioContext(),
    masterGain: micDSP.getAudioContext()?.createGain() || new AudioContext().createGain(),
    difficulty: 1,
    timeLimit: 30000,
    onComplete: (success, threatDelta) => {
      console.log(`[Minigame] Complete: success=${success}, threatDelta=${threatDelta}`);
      horrorDirector.applyThreatDelta(threatDelta);
    },
  });

  const blinkScheduler = new BlinkEventScheduler({
    baseIntervalMs: 20 * 60 * 1000,
    jitterPercent: 0.10,
    blackoutDurationMs: 20 * 60 * 1000,
    minChangesPerBlackout: 3,
    maxChangesPerBlackout: 8,
    revertProbability: 0.70,
    persistKey: 'sintonia_blink_state',
    enabled: true,
  });

  const audioCtx = micDSP.getAudioContext();
  if (audioCtx) {
    blinkScheduler.setAudioContext(audioCtx);
    const masterGain = audioCtx.createGain();
    masterGain.connect(audioCtx.destination);
    blinkScheduler.registerAudioNode('masterGain', masterGain);

    const lowpassFilter = audioCtx.createBiquadFilter();
    lowpassFilter.type = 'lowpass';
    lowpassFilter.frequency.value = 22050;
    lowpassFilter.connect(masterGain);
    blinkScheduler.registerAudioNode('lowpassFilter', lowpassFilter);

    const reverbGain = audioCtx.createGain();
    reverbGain.gain.value = 0.15;
    blinkScheduler.registerAudioNode('reverb', reverbGain);

    const delayGain = audioCtx.createGain();
    delayGain.gain.value = 0;
    blinkScheduler.registerAudioNode('delay', delayGain);
  }

  blinkScheduler.onBlackoutStartCallback((changes) => {
    console.log('[BlinkScheduler] Blackout started with', changes.length, 'changes');
    horrorDirector.forceState('BLACKOUT');
    showBlackoutIndicator(true);
  });

  blinkScheduler.onBlackoutEndCallback((persistedChanges) => {
    console.log('[BlinkScheduler] Blackout ended, persisted:', persistedChanges.length);
    horrorDirector.forceState('EXPLORATION');
    showBlackoutIndicator(false);
  });

  blinkScheduler.onChangeAppliedCallback((change) => {
    console.log('[BlinkScheduler] Change applied:', change.type, change.property);
  });

  blinkScheduler.onChangeRevertedCallback((change) => {
    console.log('[BlinkScheduler] Change reverted:', change.type, change.property);
  });

  gameComponents = {
    engine,
    micDSP,
    mimicRegistry,
    dialogueEngine,
    horrorDirector,
    jumpscareEngine,
    minigameManager,
    blinkScheduler,
    telemetry,
  };

  setupEventListeners();
  startRenderLoop();

  console.log('[SINTONÍA MUERTA] Initialized successfully');
}

function setupEventListeners(): void {
  document.addEventListener('keydown', (e) => {
    if (e.code === 'KeyM' && e.ctrlKey) {
      toggleMic();
    }
    if (e.code === 'KeyN' && e.ctrlKey) {
      toggleNet();
    }
    if (e.code === 'KeyH') {
    }
    if (e.code === 'KeyT' && e.ctrlKey) {
      forceBlackout();
    }
    if (e.code === 'KeyJ' && e.ctrlKey) {
      triggerTestJumpscare();
    }
    if (e.code === 'KeyG' && e.ctrlKey) {
      triggerTestMinigame();
    }
  });

  const calibrationOverlay = document.getElementById('calibration-overlay');
  const startBtn = document.getElementById('calibration-start');
  if (startBtn && calibrationOverlay) {
    startBtn.addEventListener('click', () => {
      calibrationOverlay.style.display = 'none';
      gameComponents?.horrorDirector.startCalibration();
    });
  }

  const holdKeyIndicator = document.getElementById('hold-key-indicator');
  if (holdKeyIndicator) {
    const updateHoldKey = () => {
      const state = gameComponents?.telemetry.getFallbackState();
      holdKeyIndicator.style.display = state?.holdKeyMode ? 'block' : 'none';
    };
    setInterval(updateHoldKey, 100);
  }
}

function startRenderLoop(): void {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
  if (!canvas) return;

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    alpha: true,
    preserveDrawingBuffer: false,
  });

  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const crtMaterial = new THREE.ShaderMaterial({
    vertexShader: CRT_VERTEX_SHADER,
    fragmentShader: CRT_FRAGMENT_SHADER,
    uniforms: {
      time: { value: 0 },
      scanlineOpacity: { value: 0.15 },
      vignetteStrength: { value: 0.3 },
      noiseOpacity: { value: 0.05 },
      crtCurve: { value: 0 },
      chromaticOffset: { value: 0 },
      resolution: { value: new THREE.Vector2(window.innerWidth, window.innerHeight) },
      tDiffuse: { value: null },
    },
  });

  const quadGeometry = new THREE.PlaneGeometry(2, 2);
  const quad = new THREE.Mesh(quadGeometry, crtMaterial);
  scene.add(quad);

  const renderTarget = new THREE.WebGLRenderTarget(window.innerWidth, window.innerHeight, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    format: THREE.RGBAFormat,
  });

  let lastFrameTime = performance.now();

  const renderLoop = (time: number) => {
    const dt = time - lastFrameTime;
    lastFrameTime = time;

    if (gameComponents) {
      gameComponents.engine.update(dt);
      gameComponents.horrorDirector.update(dt);
      gameComponents.blinkScheduler.getState();
      gameComponents.micDSP.update();
      gameComponents.dialogueEngine.update(dt);
      gameComponents.jumpscareEngine.update(dt);
      gameComponents.minigameManager.update(dt);
      gameComponents.telemetry.recordFrameTime(dt);
    }

    const state = gameComponents?.horrorDirector.getState();
    if (state) {
      const threat = gameComponents.horrorDirector.getThreat();
      const blackoutActive = gameComponents.blinkScheduler.isBlackoutActive();

      crtMaterial.uniforms.time.value = time * 0.001;
      crtMaterial.uniforms.scanlineOpacity.value = 0.15 + threat * 0.3 + (blackoutActive ? 0.25 : 0);
      crtMaterial.uniforms.vignetteStrength.value = 0.3 + threat * 0.4;
      crtMaterial.uniforms.noiseOpacity.value = 0.05 + threat * 0.2;
      crtMaterial.uniforms.crtCurve.value = threat * 0.02;
      crtMaterial.uniforms.chromaticOffset.value = threat * 3 + (blackoutActive ? 2 : 0);
    }

    renderer.setRenderTarget(renderTarget);
    renderer.render(scene, camera);

    crtMaterial.uniforms.tDiffuse.value = renderTarget.texture;
    renderer.setRenderTarget(null);
    renderer.render(scene, camera);

    animationFrameId = requestAnimationFrame(renderLoop);
  };

  animationFrameId = requestAnimationFrame(renderLoop);

  window.addEventListener('resize', () => {
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderTarget.setSize(window.innerWidth, window.innerHeight);
    crtMaterial.uniforms.resolution.value.set(window.innerWidth, window.innerHeight);
  });
}

function handleHorrorEvent(event: { type: string; data?: any }): void {
  switch (event.type) {
    case 'JUMPSCARE':
      gameComponents?.jumpscareEngine.triggerRandom(event.data?.threat || 0.5);
      break;
    case 'MINIGAME':
      gameComponents?.minigameManager.startRandomMinigame();
      break;
    case 'INTERROGATION':
      startInterrogation();
      break;
    case 'FAKEOUT':
      gameComponents?.jumpscareEngine.triggerFakeout();
      break;
    case 'BLACKOUT':
      gameComponents?.blinkScheduler.forceBlackout();
      break;
  }
}

async function startInterrogation(): Promise<void> {
  if (!gameComponents) return;

  const questions = [
    "What frequency are you tuned to?",
    "Do you hear the voices between stations?",
    "Why do you keep listening?",
    "What are you afraid of hearing?",
    "The signal is dying. Are you?",
  ];

  const question = questions[Math.floor(Math.random() * questions.length)];
  await gameComponents.dialogueEngine.startDialogue(question);

  gameComponents.dialogueEngine.onTranscription((text) => {
    addDialogueEntry('player', text);
  });

  gameComponents.dialogueEngine.onResponse((text) => {
    addDialogueEntry('entity', text);
  });
}

function addDialogueEntry(speaker: 'player' | 'entity', text: string): void {
  const log = document.getElementById('dialogue-log');
  if (!log) return;

  const entry = document.createElement('div');
  entry.className = `dialogue-entry ${speaker}`;
  entry.innerHTML = `<span class="speaker">${speaker === 'player' ? 'YOU' : 'ENTITY'}</span>: <span class="text">${text}</span>`;
  log.appendChild(entry);
  log.scrollTop = log.scrollHeight;
}

function showBlackoutIndicator(active: boolean): void {
  const indicator = document.getElementById('blackout-indicator');
  if (indicator) {
    indicator.style.display = active ? 'block' : 'none';
    if (active) {
      indicator.textContent = `BLACKOUT ACTIVE - ${Math.ceil(gameComponents!.blinkScheduler.getTimeRemainingInBlackout() / 1000)}s remaining`;
      const updateTimer = setInterval(() => {
        if (!gameComponents?.blinkScheduler.isBlackoutActive()) {
          clearInterval(updateTimer);
          return;
        }
        indicator.textContent = `BLACKOUT ACTIVE - ${Math.ceil(gameComponents!.blinkScheduler.getTimeRemainingInBlackout() / 1000)}s remaining`;
      }, 1000);
    }
  }

  const flashOverlay = document.getElementById('blink-flash-overlay');
  if (flashOverlay) {
    flashOverlay.style.opacity = active ? '0.1' : '0';
  }
}

function updateThreatHUD(threat: number): void {
  const meter = document.getElementById('threat-meter-fill');
  const value = document.getElementById('threat-value');
  if (meter) meter.style.width = `${threat * 100}%`;
  if (value) value.textContent = `${Math.round(threat * 100)}%`;

  const meterEl = document.getElementById('threat-meter');
  if (meterEl) {
    if (threat > 0.8) meterEl.classList.add('critical');
    else if (threat > 0.5) meterEl.classList.add('warning');
    else meterEl.classList.remove('critical', 'warning');
  }
}

function updateStateHUD(state: HorrorState): void {
  const el = document.getElementById('current-state');
  if (el) el.textContent = state;

  const threatMeter = document.getElementById('threat-meter');
  if (threatMeter) {
    threatMeter.className = 'threat-meter';
    threatMeter.classList.add(`state-${state.toLowerCase()}`);
  }
}

function updateTelemetryHUD(metrics: PerformanceMetrics): void {
  const fpsEl = document.getElementById('telemetry-fps');
  const frameTimeEl = document.getElementById('telemetry-frametime');
  const memoryEl = document.getElementById('telemetry-memory');
  const cpuEl = document.getElementById('telemetry-cpu');

  if (fpsEl) fpsEl.textContent = `${metrics.fps}`;
  if (frameTimeEl) frameTimeEl.textContent = `${metrics.frameTimeMs.toFixed(1)}ms`;
  if (memoryEl) memoryEl.textContent = `${metrics.memoryMb.toFixed(1)}MB`;
  if (cpuEl) cpuEl.textContent = `${metrics.cpuPercent.toFixed(1)}%`;
}

function updateFallbackHUD(state: FallbackState): void {
  const container = document.getElementById('fallback-indicators');
  if (!container) return;

  container.innerHTML = '';
  if (state.noMicMode) addFallbackBadge(container, 'NO MIC', 'warning');
  if (state.noNetMode) addFallbackBadge(container, 'OFFLINE', 'warning');
  if (state.holdKeyMode) addFallbackBadge(container, 'HOLD TO SPEAK', 'info');
  if (state.reducedQualityMode) addFallbackBadge(container, 'REDUCED QUALITY', 'danger');
  if (state.degradeLevel > 0) addFallbackBadge(container, `DEGRADE L${state.degradeLevel}`, 'danger');
}

function addFallbackBadge(container: HTMLElement, text: string, type: string): void {
  const badge = document.createElement('span');
  badge.className = `fallback-badge ${type}`;
  badge.textContent = text;
  container.appendChild(badge);
}

function toggleMic(): void {
  if (!gameComponents) return;
  const newState = !gameComponents.telemetry.getFallbackState().noMicMode;
  gameComponents.telemetry.setNoMicMode(newState);
  console.log(`[Game] No-mic mode: ${newState}`);
}

function toggleNet(): void {
  if (!gameComponents) return;
  const newState = !gameComponents.telemetry.getFallbackState().noNetMode;
  gameComponents.telemetry.setNoNetMode(newState);
  console.log(`[Game] No-net mode: ${newState}`);
}

function forceBlackout(): void {
  if (!gameComponents) return;
  gameComponents.blinkScheduler.forceBlackout();
  console.log('[Game] Forced blackout');
}

function triggerTestJumpscare(): void {
  if (!gameComponents) return;
  gameComponents.jumpscareEngine.triggerRandom(0.7);
  console.log('[Game] Test jumpscare triggered');
}

function triggerTestMinigame(): void {
  if (!gameComponents) return;
  gameComponents.minigameManager.startRandomMinigame();
  console.log('[Game] Test minigame triggered');
}

declare global {
  interface Window {
    THREE: any;
  }
}

if (typeof window !== 'undefined') {
  const script = document.createElement('script');
  script.src = 'https://cdn.jsdelivr.net/npm/three@latest/build/three.min.js';
  script.onload = () => {
    window.THREE = THREE;
    initGame().catch(console.error);
  };
  document.head.appendChild(script);
}

export { initGame, GameComponents };