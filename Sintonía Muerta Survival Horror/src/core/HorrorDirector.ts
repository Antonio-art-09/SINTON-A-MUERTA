import { FSM, State } from './FSM';
import { Scheduler, ScheduledEvent } from './Scheduler';

export type HorrorState =
  | 'IDLE'
  | 'EXPLORATION'
  | 'INTERROGATION'
  | 'JUMPSCARE'
  | 'MINIGAME'
  | 'BLACKOUT'
  | 'GAME_OVER';

export interface HorrorContext {
  threat: number;              // 0-100
  noiseFloor: number;          // calibrated ambient RMS
  adaptiveFloor: number;       // tracked floor
  lastThreatDelta: number;     // last frame threat change
  timeInState: number;         // ms in current state
  totalPlayTime: number;       // ms since game start
  jumpscaresTriggered: number;
  minigamesCompleted: number;
  minigamesFailed: number;
  blackoutsSurvived: number;
  lastJumpscareTime: number;
  lastMinigameTime: number;
  lastBlackoutTime: number;
  isCalibrated: boolean;
  fakeoutCooldown: number;
  interrogationWindow: number; // ms until next interrogation
  playerMicActivity: boolean;  // VAD from MicDSPManager
  playerSpeaking: boolean;     // STT final result
  desktopFocused: boolean;     // window focus
  batteryLevel?: number;       // for mobile
}

export interface HorrorCallbacks {
  onStateChange: (from: HorrorState, to: HorrorState, context: HorrorContext) => void;
  onThreatChange: (threat: number, delta: number, context: HorrorContext) => void;
  onJumpscare: (type: JumpscareType, intensity: number) => void;
  onMinigameStart: (type: MinigameType, difficulty: number) => void;
  onMinigameEnd: (type: MinigameType, success: boolean, timeMs: number) => void;
  onBlackoutStart: (duration: number, intensity: number) => void;
  onBlackoutEnd: (subtleChanges: SubtleChange[]) => void;
  onInterrogationStart: (windowMs: number) => void;
  onInterrogationEnd: () => void;
  onFakeout: (type: FakeoutType) => void;
  onGameOver: (reason: string, stats: HorrorContext) => void;
}

export type JumpscareType =
  | 'visual_flash'
  | 'audio_scream'
  | 'ui_corruption'
  | 'fullscreen_entity'
  | 'mic_feedback'
  | 'desktop_glitch'
  | 'fake_crash'
  | 'audio_cut';

export type MinigameType =
  | 'dial_alignment'
  | 'morse_relay'
  | 'demagnetization'
  | 'buffer_purge';

export type FakeoutType =
  | 'false_threat_spike'
  | 'phantom_voice'
  | 'ui_flicker'
  | 'silence_drop'
  | 'frequency_drift';

export interface SubtleChange {
  type: 'css_var' | 'dom_attr' | 'audio_param' | 'storage';
  target: string;
  from: any;
  to: any;
  revertAfter?: number; // ms, undefined = permanent until next blackout
}

const THREAT_CONFIG = {
  // Base weights
  wRMS: 0.35,
  wPeak: 0.15,
  wVAD: 0.25,
  wClip: 0.25,

  // Calibration
  calibrationDuration: 3000, // ms
  minNoiseFloor: 0.0001,
  maxNoiseFloor: 0.1,

  // Threat bounds
  minThreat: 0,
  maxThreat: 100,

  // Decay rates per state (per second)
  decayRates: {
    IDLE: 8,
    EXPLORATION: 3,
    INTERROGATION: -2, // threat rises during interrogation
    JUMPSCARE: 0,
    MINIGAME: 1,
    BLACKOUT: 0,
    GAME_OVER: 0,
  },

  // Floor adaptation
  floorAdaptRate: 0.001, // per frame
  floorAdaptThreshold: 1.5, // x noiseFloor to trigger adaptation

  // Clipping penalty
  clipPenalty: 15,
  clipRecoveryTime: 2000, // ms

  // State transition thresholds
  interrogationThreatThreshold: 40,
  jumpscareThreatThreshold: 70,
  blackoutThreatThreshold: 85,
  gameOverThreatThreshold: 100,

  // Cooldowns (ms)
  jumpscareCooldown: 45000,      // 45s between jumpscares
  minigameCooldown: 60000,       // 60s between minigames
  blackoutCooldown: 1200000,     // 20min between blackouts
  fakeoutCooldown: 15000,        // 15s between fakeouts
  interrogationWindow: 30000,    // 30s interrogation window
  interrogationCooldown: 90000,  // 90s between interrogations
};

interface ScheduledHorrorEvent extends ScheduledEvent {
  horrorType: 'jumpscare' | 'minigame' | 'blackout' | 'fakeout' | 'interrogation';
  payload?: any;
}

export class HorrorDirector {
  private readonly fsm: FSM<HorrorContext, HorrorState>;
  private readonly scheduler: Scheduler;
  private readonly callbacks: HorrorCallbacks;
  private readonly context: HorrorContext;
  private readonly config = { ...THREAT_CONFIG };

  // Threat calculation
  private calibrationSamples: number[] = [];
  private calibrationStartTime = 0;
  private clipDetected = false;
  private clipRecoveryTimer = 0;

  // State timing
  private stateEnterTime = 0;
  private lastUpdateTime = 0;
  private frameCount = 0;

  // Scheduled event IDs for cancellation
  private scheduledEvents: Map<string, number> = new Map();

  constructor(callbacks: HorrorCallbacks) {
    this.callbacks = callbacks;

    // Initialize context
    this.context = {
      threat: 0,
      noiseFloor: 0.001,
      adaptiveFloor: 0.001,
      lastThreatDelta: 0,
      timeInState: 0,
      totalPlayTime: 0,
      jumpscaresTriggered: 0,
      minigamesCompleted: 0,
      minigamesFailed: 0,
      blackoutsSurvived: 0,
      lastJumpscareTime: -Infinity,
      lastMinigameTime: -Infinity,
      lastBlackoutTime: -Infinity,
      isCalibrated: false,
      fakeoutCooldown: 0,
      interrogationWindow: 0,
      playerMicActivity: false,
      playerSpeaking: false,
      desktopFocused: true,
    };

    // Initialize scheduler (persists to localStorage)
    this.scheduler = new Scheduler('sintonía_muerta_horror');

    // Build FSM
    this.fsm = this.buildFSM();

    // Load any persisted events
    this.loadPersistedEvents();

    // Start in IDLE
    this.fsm.transition('IDLE');
  }

  private buildFSM(): FSM<HorrorContext, HorrorState> {
    const fsm = new FSM<HorrorContext, HorrorState>(this.context);

    // IDLE: Waiting for calibration or player to start
    fsm.addState('IDLE', {
      enter: async (ctx) => {
        this.stateEnterTime = performance.now();
        if (!ctx.isCalibrated) {
          this.startCalibration();
        }
      },
      update: (ctx, dt) => {
        if (!ctx.isCalibrated) {
          this.updateCalibration(dt);
        } else if (ctx.totalPlayTime > 5000) {
          // Auto-transition to EXPLORATION after 5s calibrated
          this.fsm.transition('EXPLORATION');
        }
      },
      exit: () => { },
    });

    // EXPLORATION: Normal gameplay, threat rises/falls with mic
    fsm.addState('EXPLORATION', {
      enter: async (ctx) => {
        this.stateEnterTime = performance.now();
        this.scheduleNextFakeout();
        this.scheduleNextInterrogation();
      },
      update: (ctx, dt) => {
        this.updateThreat(dt);
        this.checkTransitions();
        this.updateCooldowns(dt);
        this.maybeTriggerFakeout();
      },
      exit: () => { },
    });

    // INTERROGATION: Entity asks questions, player must respond
    fsm.addState('INTERROGATION', {
      enter: async (ctx) => {
        this.stateEnterTime = performance.now();
        ctx.interrogationWindow = this.config.interrogationWindow;
        this.callbacks.onInterrogationStart(ctx.interrogationWindow);

        // Threat rises during interrogation
        // Schedule end of interrogation
        this.scheduleEvent('interrogation_end', this.config.interrogationWindow, {
          horrorType: 'interrogation_end',
        });
      },
      update: (ctx, dt) => {
        this.updateThreat(dt);
        ctx.interrogationWindow -= dt;

        // Threat naturally increases during interrogation
        ctx.threat = Math.min(this.config.maxThreat, ctx.threat + dt * 0.5);

        if (ctx.interrogationWindow <= 0) {
          this.fsm.transition('EXPLORATION');
        }
      },
      exit: (ctx) => {
        this.callbacks.onInterrogationEnd();
        ctx.interrogationWindow = 0;
      },
    });

    // JUMPSCARE: Intense scare moment
    fsm.addState('JUMPSCARE', {
      enter: async (ctx) => {
        this.stateEnterTime = performance.now();
        ctx.jumpscaresTriggered++;
        ctx.lastJumpscareTime = ctx.totalPlayTime;

        const type = this.selectJumpscareType(ctx.threat);
        const intensity = this.calculateJumpscareIntensity(ctx.threat);
        this.callbacks.onJumpscare(type, intensity);

        // Jumpscare lasts 2-4 seconds
        const duration = 2000 + Math.random() * 2000;
        this.scheduleEvent('jumpscare_end', duration, { horrorType: 'jumpscare_end' });
      },
      update: (ctx, dt) => {
        // No threat decay during jumpscare
      },
      exit: () => { },
    });

    // MINIGAME: Tension minigame
    fsm.addState('MINIGAME', {
      enter: async (ctx) => {
        this.stateEnterTime = performance.now();
        ctx.lastMinigameTime = ctx.totalPlayTime;

        const type = this.selectMinigameType();
        const difficulty = this.calculateMinigameDifficulty(ctx.threat);
        this.callbacks.onMinigameStart(type, difficulty);

        // Store minigame type in context for completion handler
        (ctx as any).currentMinigame = type;
        (ctx as any).minigameStartTime = performance.now();
        (ctx as any).minigameDifficulty = difficulty;
      },
      update: (ctx, dt) => {
        this.updateThreat(dt);
        // Minigame logic handled externally via callbacks
      },
      exit: (ctx) => {
        const minigameType = (ctx as any).currentMinigame;
        const startTime = (ctx as any).minigameStartTime;
        const success = (ctx as any).minigameSuccess;
        const timeMs = performance.now() - startTime;

        if (success) {
          ctx.minigamesCompleted++;
          // Threat reduction reward
          ctx.threat = Math.max(0, ctx.threat - 15);
        } else {
          ctx.minigamesFailed++;
          // Threat penalty
          ctx.threat = Math.min(this.config.maxThreat, ctx.threat + 10);
        }

        this.callbacks.onMinigameEnd(minigameType, success, timeMs);
        delete (ctx as any).currentMinigame;
        delete (ctx as any).minigameStartTime;
        delete (ctx as any).minigameSuccess;
        delete (ctx as any).minigameDifficulty;
      },
    });

    // BLACKOUT: ~20min persistent event with subtle changes
    fsm.addState('BLACKOUT', {
      enter: async (ctx) => {
        this.stateEnterTime = performance.now();
        ctx.blackoutsSurvived++;
        ctx.lastBlackoutTime = ctx.totalPlayTime;

        const duration = 20 * 60 * 1000; // 20 minutes
        const intensity = Math.min(1, ctx.threat / 100);
        const subtleChanges = this.generateSubtleChanges(intensity);

        this.callbacks.onBlackoutStart(duration, intensity);

        // Apply subtle changes immediately
        this.applySubtleChanges(subtleChanges);

        // Schedule end
        this.scheduleEvent('blackout_end', duration, {
          horrorType: 'blackout_end',
          payload: { subtleChanges },
        });

        // Schedule intermittent scares during blackout
        this.scheduleBlackoutScares(duration);
      },
      update: (ctx, dt) => {
        // Threat doesn't decay during blackout
      },
      exit: (ctx) => {
        const event = this.scheduledEvents.get('blackout_end');
        const subtleChanges = event ? (this.scheduler.getEvent(event) as ScheduledHorrorEvent)?.payload?.subtleChanges || [] : [];
        this.callbacks.onBlackoutEnd(subtleChanges);
        // Some changes revert, some persist
        this.revertSubtleChanges(subtleChanges);
      },
    });

    // GAME_OVER
    fsm.addState('GAME_OVER', {
      enter: async (ctx) => {
        this.callbacks.onGameOver('Threshold exceeded', { ...ctx });
      },
      update: () => { },
      exit: () => { },
    });

    return fsm;
  }

  // Public API
  update(dt: number): void {
    this.context.totalPlayTime += dt;
    this.context.timeInState = performance.now() - this.stateEnterTime;
    this.fsm.update(dt);
    this.frameCount++;
    this.lastUpdateTime = performance.now();
  }

  // Called from MicDSPManager with audio metrics
  onAudioMetrics(metrics: {
    rms: number;
    peak: number;
    vad: boolean;
    clipped: boolean;
    threatDelta: number;
  }): void {
    this.context.playerMicActivity = metrics.vad;

    if (metrics.clipped && !this.clipDetected) {
      this.clipDetected = true;
      this.clipRecoveryTimer = this.config.clipRecoveryTime;
      // Immediate threat spike
      this.context.threat = Math.min(this.config.maxThreat, this.context.threat + this.config.clipPenalty);
      this.callbacks.onThreatChange(this.context.threat, this.config.clipPenalty, this.context);
    }

    // Use threat delta from MicDSPManager (already calculated with formula)
    this.context.lastThreatDelta = metrics.threatDelta;
    this.context.threat = Math.max(this.config.minThreat, Math.min(this.config.maxThreat, this.context.threat + metrics.threatDelta));

    if (this.context.lastThreatDelta !== 0) {
      this.callbacks.onThreatChange(this.context.threat, this.context.lastThreatDelta, this.context);
    }

    // Adaptive floor tracking
    if (this.context.isCalibrated) {
      this.updateAdaptiveFloor(metrics.rms);
    }
  }

  // Called when player speaks (STT final result)
  onPlayerSpeech(): void {
    this.context.playerSpeaking = true;
    // Speaking reduces threat slightly (relief)
    this.context.threat = Math.max(0, this.context.threat - 3);
    this.callbacks.onThreatChange(this.context.threat, -3, this.context);

    // Reset speaking flag after short delay
    setTimeout(() => { this.context.playerSpeaking = false; }, 1000);
  }

  // Called when minigame completes
  onMinigameComplete(success: boolean): void {
    (this.context as any).minigameSuccess = success;
    this.fsm.transition('EXPLORATION');
  }

  // Called when window focus changes
  onFocusChange(focused: boolean): void {
    this.context.desktopFocused = focused;
    if (!focused) {
      // Player alt-tabbed - increase threat
      this.context.threat = Math.min(this.config.maxThreat, this.context.threat + 5);
    }
  }

  // Called when battery changes (mobile)
  onBatteryChange(level: number): void {
    this.context.batteryLevel = level;
    if (level < 0.2) {
      // Low battery - subtle threat increase
      this.context.threat = Math.min(this.config.maxThreat, this.context.threat + 1);
    }
  }

  getCurrentState(): HorrorState {
    return this.fsm.currentState;
  }

  getContext(): Readonly<HorrorContext> {
    return this.context;
  }

  getThreat(): number {
    return this.context.threat;
  }

  // Force state transition (for testing/debugging)
  forceTransition(state: HorrorState): void {
    this.fsm.transition(state);
  }

  // Calibration
  private startCalibration(): void {
    this.calibrationSamples = [];
    this.calibrationStartTime = performance.now();
    this.context.isCalibrated = false;
  }

  private updateCalibration(dt: number): void {
    // MicDSPManager feeds metrics via onAudioMetrics during calibration
    // We collect RMS samples for 3 seconds
    if (this.calibrationSamples.length > 0) {
      const elapsed = performance.now() - this.calibrationStartTime;
      if (elapsed >= this.config.calibrationDuration) {
        this.finishCalibration();
      }
    }
  }

  private finishCalibration(): void {
    if (this.calibrationSamples.length === 0) {
      this.context.noiseFloor = this.config.minNoiseFloor;
    } else {
      // Use median of samples for noise floor
      const sorted = [...this.calibrationSamples].sort((a, b) => a - b);
      this.context.noiseFloor = sorted[Math.floor(sorted.length / 2)];
    }
    this.context.noiseFloor = Math.max(this.config.minNoiseFloor, Math.min(this.config.maxNoiseFloor, this.context.noiseFloor));
    this.context.adaptiveFloor = this.context.noiseFloor;
    this.context.isCalibrated = true;
    this.calibrationSamples = [];
  }

  // Called during calibration to collect RMS samples
  collectCalibrationSample(rms: number): void {
    if (!this.context.isCalibrated) {
      this.calibrationSamples.push(rms);
    }
  }

  // Threat calculation
  private updateThreat(dt: number): void {
    const state = this.fsm.currentState;
    const decayRate = this.config.decayRates[state] || 0;
    const decay = decayRate * (dt / 1000);

    if (decay !== 0) {
      const oldThreat = this.context.threat;
      this.context.threat = Math.max(this.config.minThreat, Math.min(this.config.maxThreat, this.context.threat + decay));
      if (this.context.threat !== oldThreat) {
        this.context.lastThreatDelta = this.context.threat - oldThreat;
        this.callbacks.onThreatChange(this.context.threat, this.context.lastThreatDelta, this.context);
      }
    }

    // Clip recovery
    if (this.clipDetected) {
      this.clipRecoveryTimer -= dt;
      if (this.clipRecoveryTimer <= 0) {
        this.clipDetected = false;
      }
    }
  }

  private updateAdaptiveFloor(rms: number): void {
    // Slowly adapt floor upward if ambient noise increases
    if (rms > this.context.adaptiveFloor * this.config.floorAdaptThreshold) {
      this.context.adaptiveFloor += (rms - this.context.adaptiveFloor) * this.config.floorAdaptRate;
    }
    // Floor never goes below calibrated noiseFloor
    this.context.adaptiveFloor = Math.max(this.context.noiseFloor, this.context.adaptiveFloor);
  }

  private checkTransitions(): void {
    const ctx = this.context;
    const now = ctx.totalPlayTime;

    // GAME_OVER check
    if (ctx.threat >= this.config.gameOverThreatThreshold) {
      this.fsm.transition('GAME_OVER');
      return;
    }

    // BLACKOUT check (threat-based + cooldown)
    if (ctx.threat >= this.config.blackoutThreatThreshold &&
        now - ctx.lastBlackoutTime >= this.config.blackoutCooldown) {
      this.fsm.transition('BLACKOUT');
      return;
    }

    // JUMPSCARE check (threat-based + cooldown)
    if (ctx.threat >= this.config.jumpscareThreatThreshold &&
        now - ctx.lastJumpscareTime >= this.config.jumpscareCooldown &&
        this.fsm.currentState !== 'JUMPSCARE' &&
        this.fsm.currentState !== 'MINIGAME' &&
        this.fsm.currentState !== 'BLACKOUT') {
      this.fsm.transition('JUMPSCARE');
      return;
    }

    // MINIGAME check (threat-based + cooldown)
    if (ctx.threat >= this.config.interrogationThreatThreshold &&
        now - ctx.lastMinigameTime >= this.config.minigameCooldown &&
        this.fsm.currentState === 'EXPLORATION') {
      this.fsm.transition('MINIGAME');
      return;
    }

    // INTERROGATION check (cooldown-based)
    if (now - ctx.lastMinigameTime >= this.config.interrogationCooldown &&
        this.fsm.currentState === 'EXPLORATION' &&
        ctx.interrogationWindow <= 0) {
      this.fsm.transition('INTERROGATION');
      return;
    }
  }

  private updateCooldowns(dt: number): void {
    this.context.fakeoutCooldown = Math.max(0, this.context.fakeoutCooldown - dt);
  }

  // Fakeouts
  private scheduleNextFakeout(): void {
    const delay = this.config.fakeoutCooldown + Math.random() * 30000; // 15-45s
    this.scheduleEvent('fakeout', delay, { horrorType: 'fakeout' });
  }

  private maybeTriggerFakeout(): void {
    if (this.context.fakeoutCooldown <= 0 && Math.random() < 0.001) { // ~0.1% per frame
      this.triggerFakeout();
    }
  }

  private triggerFakeout(): void {
    const types: FakeoutType[] = [
      'false_threat_spike',
      'phantom_voice',
      'ui_flicker',
      'silence_drop',
      'frequency_drift',
    ];
    const type = types[Math.floor(Math.random() * types.length)];
    this.callbacks.onFakeout(type);
    this.context.fakeoutCooldown = this.config.fakeoutCooldown;
    this.scheduleNextFakeout();
  }

  // Interrogation scheduling
  private scheduleNextInterrogation(): void {
    const delay = this.config.interrogationCooldown + Math.random() * 60000; // 90-150s
    this.scheduleEvent('interrogation', delay, { horrorType: 'interrogation' });
  }

  // Jumpscare selection
  private selectJumpscareType(threat: number): JumpscareType {
    const types: JumpscareType[] = [
      'visual_flash',
      'audio_scream',
      'ui_corruption',
      'fullscreen_entity',
      'mic_feedback',
      'desktop_glitch',
      'fake_crash',
      'audio_cut',
    ];

    // Higher threat = more intense jumpscares
    if (threat > 90) {
      return types[Math.floor(Math.random() * 3) + 3]; // fullscreen_entity, mic_feedback, desktop_glitch
    }
    if (threat > 80) {
      return types[Math.floor(Math.random() * 3) + 1]; // audio_scream, ui_corruption, fullscreen_entity
    }
    return types[Math.floor(Math.random() * 2)]; // visual_flash, audio_scream
  }

  private calculateJumpscareIntensity(threat: number): number {
    return Math.min(1, threat / 100);
  }

  // Minigame selection
  private selectMinigameType(): MinigameType {
    const types: MinigameType[] = [
      'dial_alignment',
      'morse_relay',
      'demagnetization',
      'buffer_purge',
    ];
    return types[Math.floor(Math.random() * types.length)];
  }

  private calculateMinigameDifficulty(threat: number): number {
    // 0.3 to 1.0 based on threat
    return 0.3 + (threat / 100) * 0.7;
  }

  // Blackout subtle changes
  private generateSubtleChanges(intensity: number): SubtleChange[] {
    const changes: SubtleChange[] = [];
    const numChanges = Math.floor(3 + intensity * 5); // 3-8 changes

    const cssVars = [
      '--bg-color', '--text-color', '--accent-color', '--threat-color',
      '--scanline-opacity', '--noise-opacity', '--crt-curvature',
    ];

    const domAttrs = [
      { target: 'body', attr: 'data-corrupted' },
      { target: '#dialogue-log', attr: 'data-glitch' },
      { target: '#threat-meter', attr: 'data-unstable' },
    ];

    const audioParams = [
      'masterVolume', 'reverbWet', 'bitcrushAmount', 'filterFreq',
    ];

    for (let i = 0; i < numChanges; i++) {
      const roll = Math.random();
      if (roll < 0.5) {
        // CSS variable change
        const varName = cssVars[Math.floor(Math.random() * cssVars.length)];
        changes.push({
          type: 'css_var',
          target: varName,
          from: getComputedStyle(document.documentElement).getPropertyValue(varName).trim(),
          to: this.generateCorruptedValue(varName),
          revertAfter: Math.random() > 0.3 ? 20 * 60 * 1000 : undefined, // 70% revert after blackout
        });
      } else if (roll < 0.8) {
        // DOM attribute
        const attr = domAttrs[Math.floor(Math.random() * domAttrs.length)];
        changes.push({
          type: 'dom_attr',
          target: `${attr.target}[${attr.attr}]`,
          from: document.querySelector(attr.target)?.getAttribute(attr.attr) || '',
          to: 'true',
          revertAfter: Math.random() > 0.5 ? 20 * 60 * 1000 : undefined,
        });
      } else {
        // Audio parameter
        const param = audioParams[Math.floor(Math.random() * audioParams.length)];
        changes.push({
          type: 'audio_param',
          target: param,
          from: 0,
          to: Math.random() * intensity,
          revertAfter: 20 * 60 * 1000,
        });
      }
    }

    // Always add one persistent storage change
    changes.push({
      type: 'storage',
      target: 'blackout_count',
      from: parseInt(localStorage.getItem('blackout_count') || '0'),
      to: parseInt(localStorage.getItem('blackout_count') || '0') + 1,
    });

    return changes;
  }

  private generateCorruptedValue(varName: string): string {
    const base = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();

    if (varName.includes('color')) {
      // Shift hue
      return base.replace(/hsl?\((\d+)/, (_, h) => `hsl(${(parseInt(h) + Math.floor(Math.random() * 60) - 30) % 360}`);
    }
    if (varName.includes('opacity')) {
      const val = parseFloat(base);
      return String(Math.min(1, Math.max(0, val + (Math.random() - 0.5) * 0.3)));
    }
    if (varName.includes('curvature')) {
      const val = parseFloat(base);
      return String(Math.min(100, Math.max(0, val + (Math.random() - 0.5) * 20)));
    }
    return base;
  }

  private applySubtleChanges(changes: SubtleChange[]): void {
    for (const change of changes) {
      switch (change.type) {
        case 'css_var':
          document.documentElement.style.setProperty(change.target, change.to);
          break;
        case 'dom_attr':
          const [selector, attr] = change.target.split('[');
          const attrName = attr.replace(']', '');
          document.querySelector(selector)?.setAttribute(attrName, change.to);
          break;
        case 'audio_param':
          // Handled by audio engine
          window.dispatchEvent(new CustomEvent('horror_audio_param', { detail: change }));
          break;
        case 'storage':
          localStorage.setItem(change.target, String(change.to));
          break;
      }
    }
  }

  private revertSubtleChanges(changes: SubtleChange[]): void {
    for (const change of changes) {
      if (change.revertAfter !== undefined && change.type !== 'storage') {
        setTimeout(() => {
          switch (change.type) {
            case 'css_var':
              document.documentElement.style.setProperty(change.target, change.from);
              break;
            case 'dom_attr':
              const [selector, attr] = change.target.split('[');
              const attrName = attr.replace(']', '');
              const el = document.querySelector(selector);
              if (change.from) el?.setAttribute(attrName, change.from);
              else el?.removeAttribute(attrName);
              break;
            case 'audio_param':
              window.dispatchEvent(new CustomEvent('horror_audio_param_revert', { detail: change }));
              break;
          }
        }, change.revertAfter);
      }
    }
  }

  private scheduleBlackoutScares(totalDuration: number): void {
    const numScares = 3 + Math.floor(Math.random() * 3); // 3-5 scares
    for (let i = 0; i < numScares; i++) {
      const delay = (totalDuration / (numScares + 1)) * (i + 1) + (Math.random() - 0.5) * 30000;
      this.scheduleEvent(`blackout_scare_${i}`, delay, {
        horrorType: 'jumpscare',
        payload: { isBlackoutScare: true },
      });
    }
  }

  // Scheduler integration
  private scheduleEvent(id: string, delayMs: number, event: Omit<ScheduledHorrorEvent, 'id' | 'time'>): void {
    const scheduledTime = Date.now() + delayMs;
    const fullEvent: ScheduledHorrorEvent = {
      id,
      time: scheduledTime,
      ...event,
    };

    this.scheduler.schedule(fullEvent);
    this.scheduledEvents.set(id, scheduledTime);

    // Set up callback
    this.scheduler.onEvent(id, (e) => this.handleScheduledEvent(e as ScheduledHorrorEvent));
  }

  private handleScheduledEvent(event: ScheduledHorrorEvent): void {
    this.scheduledEvents.delete(event.id);

    switch (event.horrorType) {
      case 'jumpscare':
      case 'jumpscare_end':
        if (this.fsm.currentState === 'JUMPSCARE') {
          this.fsm.transition('EXPLORATION');
        } else if (event.payload?.isBlackoutScare && this.fsm.currentState === 'BLACKOUT') {
          // Trigger mini jumpscare during blackout
          const type = this.selectJumpscareType(this.context.threat);
          this.callbacks.onJumpscare(type, 0.5);
        }
        break;

      case 'minigame':
        if (this.fsm.currentState === 'EXPLORATION') {
          this.fsm.transition('MINIGAME');
        }
        break;

      case 'blackout':
        if (this.fsm.currentState !== 'BLACKOUT' && this.fsm.currentState !== 'GAME_OVER') {
          this.fsm.transition('BLACKOUT');
        }
        break;

      case 'blackout_end':
        if (this.fsm.currentState === 'BLACKOUT') {
          this.fsm.transition('EXPLORATION');
        }
        break;

      case 'fakeout':
        this.triggerFakeout();
        break;

      case 'interrogation':
        if (this.fsm.currentState === 'EXPLORATION') {
          this.fsm.transition('INTERROGATION');
        }
        break;

      case 'interrogation_end':
        if (this.fsm.currentState === 'INTERROGATION') {
          this.fsm.transition('EXPLORATION');
        }
        break;
    }
  }

  private loadPersistedEvents(): void {
    const events = this.scheduler.getAllEvents();
    for (const event of events) {
      if (event.time > Date.now()) {
        const horrorEvent = event as ScheduledHorrorEvent;
        const delay = event.time - Date.now();
        this.scheduledEvents.set(horrorEvent.id, event.time);
        this.scheduler.onEvent(horrorEvent.id, (e) => this.handleScheduledEvent(e as ScheduledHorrorEvent));
      } else {
        // Expired event - clean up
        this.scheduler.cancel(event.id);
      }
    }
  }

  // Debug/Dev tools
  debugPrintState(): void {
    console.log('=== HORROR DIRECTOR ===');
    console.log('State:', this.fsm.currentState);
    console.log('Threat:', this.context.threat.toFixed(1));
    console.log('Noise Floor:', this.context.noiseFloor.toFixed(6));
    console.log('Adaptive Floor:', this.context.adaptiveFloor.toFixed(6));
    console.log('Calibrated:', this.context.isCalibrated);
    console.log('Time in State:', (this.context.timeInState / 1000).toFixed(1), 's');
    console.log('Total Play Time:', (this.context.totalPlayTime / 1000).toFixed(1), 's');
    console.log('Jumpscares:', this.context.jumpscaresTriggered);
    console.log('Minigames:', this.context.minigamesCompleted, '/', this.context.minigamesFailed);
    console.log('Blackouts:', this.context.blackoutsSurvived);
    console.log('Scheduled Events:', this.scheduledEvents.size);
  }

  dispose(): void {
    this.scheduler.dispose();
    this.fsm.dispose();
  }
}