import { Scheduler, ScheduledEvent, SchedulerConfig } from './Scheduler.js';

export interface BlinkEventConfig extends SchedulerConfig {
  baseIntervalMs: number;
  jitterPercent: number;
  blackoutDurationMs: number;
  minChangesPerBlackout: number;
  maxChangesPerBlackout: number;
  revertProbability: number;
  persistKey: string;
}

export interface BlinkChange {
  id: string;
  type: 'css_variable' | 'dom_attribute' | 'audio_parameter' | 'localstorage_flag';
  target: string;
  property: string;
  originalValue: string;
  blackoutValue: string;
  revert: boolean;
  applied: boolean;
}

export interface BlackoutState {
  active: boolean;
  startTime: number;
  endTime: number;
  changes: BlinkChange[];
  scheduledNext: number;
}

const DEFAULT_CONFIG: BlinkEventConfig = {
  baseIntervalMs: 20 * 60 * 1000,
  jitterPercent: 0.10,
  blackoutDurationMs: 20 * 60 * 1000,
  minChangesPerBlackout: 3,
  maxChangesPerBlackout: 8,
  revertProbability: 0.70,
  persistKey: 'sintonia_blink_state',
  enabled: true,
  catchUp: true,
};

const CSS_VARIABLES = [
  { name: '--bg-tint', original: 'rgba(0, 0, 0, 0)', blackout: 'rgba(20, 0, 5, 0.3)' },
  { name: '--text-glow', original: '0 0 0 transparent', blackout: '0 0 10px rgba(255, 0, 50, 0.5)' },
  { name: '--scanline-opacity', original: '0.15', blackout: '0.4' },
  { name: '--vignette-strength', original: '0.3', blackout: '0.7' },
  { name: '--noise-opacity', original: '0.05', blackout: '0.25' },
  { name: '--crt-curve', original: '0', blackout: '0.02' },
  { name: '--chromatic-offset', original: '0px', blackout: '2px' },
  { name: '--ui-flicker-speed', original: '0s', blackout: '0.1s' },
];

const DOM_ATTRIBUTES = [
  { selector: 'body', attr: 'data-haunted', original: 'false', blackout: 'true' },
  { selector: '#hud', attr: 'data-corrupted', original: 'false', blackout: 'true' },
  { selector: '#dialogue-log', attr: 'data-signal-lost', original: 'false', blackout: 'true' },
  { selector: '#minigame-overlay', attr: 'data-static', original: 'false', blackout: 'true' },
  { selector: '.threat-meter', attr: 'data-unstable', original: 'false', blackout: 'true' },
];

const AUDIO_PARAMETERS = [
  { target: 'masterGain', param: 'gain', original: '1.0', blackout: '0.3' },
  { target: 'lowpassFilter', param: 'frequency', original: '22050', blackout: '4000' },
  { target: 'reverb', param: 'wet', original: '0.15', blackout: '0.5' },
  { target: 'delay', param: 'feedback', original: '0', blackout: '0.3' },
];

const LOCALSTORAGE_FLAGS = [
  { key: 'entity_present', original: 'false', blackout: 'true' },
  { key: 'signal_lost', original: 'false', blackout: 'true' },
  { key: 'frequency_drift', original: 'false', blackout: 'true' },
  { key: 'audio_corrupted', original: 'false', blackout: 'true' },
  { key: 'visual_glitch', original: 'false', blackout: 'true' },
];

function generateId(): string {
  return `blink_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function applyJitter(baseMs: number, jitterPercent: number): number {
  const jitter = baseMs * jitterPercent;
  return baseMs + (Math.random() * 2 - 1) * jitter;
}

function getRandomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function shuffleArray<T>(array: T[]): T[] {
  const result = [...array];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export class BlinkEventScheduler {
  private scheduler: Scheduler;
  private config: BlinkEventConfig;
  private state: BlackoutState;
  private audioContext: AudioContext | null = null;
  private audioNodes: Map<string, AudioNode> = new Map();
  private onBlackoutStart: ((changes: BlinkChange[]) => void) | null = null;
  private onBlackoutEnd: ((persistedChanges: BlinkChange[]) => void) | null = null;
  private onChangeApplied: ((change: BlinkChange) => void) | null = null;
  private onChangeReverted: ((change: BlinkChange) => void) | null = null;

  constructor(config: Partial<BlinkEventConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.scheduler = new Scheduler(this.config);

    this.state = this.loadState();

    this.scheduler.onEvent = (event) => this.handleScheduledEvent(event);

    if (this.state.active && this.state.endTime > Date.now()) {
      this.resumeActiveBlackout();
    } else if (this.state.scheduledNext > 0) {
      this.scheduleNextBlackout(this.state.scheduledNext);
    } else {
      this.scheduleNextBlackout();
    }
  }

  setAudioContext(ctx: AudioContext): void {
    this.audioContext = ctx;
  }

  registerAudioNode(name: string, node: AudioNode): void {
    this.audioNodes.set(name, node);
  }

  onBlackoutStartCallback(cb: (changes: BlinkChange[]) => void): void {
    this.onBlackoutStart = cb;
  }

  onBlackoutEndCallback(cb: (persistedChanges: BlinkChange[]) => void): void {
    this.onBlackoutEnd = cb;
  }

  onChangeAppliedCallback(cb: (change: BlinkChange) => void): void {
    this.onChangeApplied = cb;
  }

  onChangeRevertedCallback(cb: (change: BlinkChange) => void): void {
    this.onChangeReverted = cb;
  }

  private loadState(): BlackoutState {
    try {
      const stored = localStorage.getItem(this.config.persistKey);
      if (stored) {
        const parsed = JSON.parse(stored);
        return {
          active: parsed.active ?? false,
          startTime: parsed.startTime ?? 0,
          endTime: parsed.endTime ?? 0,
          changes: parsed.changes ?? [],
          scheduledNext: parsed.scheduledNext ?? 0,
        };
      }
    } catch (e) {
      console.warn('[BlinkEventScheduler] Failed to load state:', e);
    }
    return {
      active: false,
      startTime: 0,
      endTime: 0,
      changes: [],
      scheduledNext: 0,
    };
  }

  private saveState(): void {
    try {
      localStorage.setItem(this.config.persistKey, JSON.stringify(this.state));
    } catch (e) {
      console.warn('[BlinkEventScheduler] Failed to save state:', e);
    }
  }

  private scheduleNextBlackout(atTime?: number): void {
    const now = Date.now();
    const nextTime = atTime ?? now + applyJitter(this.config.baseIntervalMs, this.config.jitterPercent);
    this.state.scheduledNext = nextTime;
    this.saveState();

    this.scheduler.schedule({
      id: `blink_${nextTime}`,
      time: nextTime,
      callback: () => this.triggerBlackout(),
      persist: true,
    });
  }

  private triggerBlackout(): void {
    const now = Date.now();
    const numChanges = getRandomInt(this.config.minChangesPerBlackout, this.config.maxChangesPerBlackout);
    const changes = this.generateChanges(numChanges);

    this.state = {
      active: true,
      startTime: now,
      endTime: now + this.config.blackoutDurationMs,
      changes,
      scheduledNext: 0,
    };
    this.saveState();

    this.applyChanges(changes);

    this.scheduler.schedule({
      id: `blink_end_${now}`,
      time: this.state.endTime,
      callback: () => this.endBlackout(),
      persist: true,
    });

    if (this.onBlackoutStart) {
      this.onBlackoutStart(changes);
    }

    this.scheduleVisualIndicators();
  }

  private resumeActiveBlackout(): void {
    const now = Date.now();
    const remaining = this.state.endTime - now;

    if (remaining <= 0) {
      this.endBlackout();
      return;
    }

    this.applyChanges(this.state.changes.filter(c => !c.applied));

    this.scheduler.schedule({
      id: `blink_end_resume_${this.state.endTime}`,
      time: this.state.endTime,
      callback: () => this.endBlackout(),
      persist: true,
    });

    if (this.onBlackoutStart) {
      this.onBlackoutStart(this.state.changes);
    }

    this.scheduleVisualIndicators();
  }

  private generateChanges(count: number): BlinkChange[] {
    const allPossibleChanges: Omit<BlinkChange, 'id' | 'revert' | 'applied'>[] = [];

    for (const cv of CSS_VARIABLES) {
      allPossibleChanges.push({
        type: 'css_variable',
        target: ':root',
        property: cv.name,
        originalValue: cv.original,
        blackoutValue: cv.blackout,
      });
    }

    for (const da of DOM_ATTRIBUTES) {
      allPossibleChanges.push({
        type: 'dom_attribute',
        target: da.selector,
        property: da.attr,
        originalValue: da.original,
        blackoutValue: da.blackout,
      });
    }

    for (const ap of AUDIO_PARAMETERS) {
      allPossibleChanges.push({
        type: 'audio_parameter',
        target: ap.target,
        property: ap.param,
        originalValue: ap.original,
        blackoutValue: ap.blackout,
      });
    }

    for (const lf of LOCALSTORAGE_FLAGS) {
      allPossibleChanges.push({
        type: 'localstorage_flag',
        target: 'localStorage',
        property: lf.key,
        originalValue: lf.original,
        blackoutValue: lf.blackout,
      });
    }

    const shuffled = shuffleArray(allPossibleChanges);
    const selected = shuffled.slice(0, count);

    return selected.map(change => ({
      ...change,
      id: generateId(),
      revert: Math.random() < this.config.revertProbability,
      applied: false,
    }));
  }

  private applyChanges(changes: BlinkChange[]): void {
    for (const change of changes) {
      if (change.applied) continue;

      try {
        switch (change.type) {
          case 'css_variable':
            this.applyCssVariable(change);
            break;
          case 'dom_attribute':
            this.applyDomAttribute(change);
            break;
          case 'audio_parameter':
            this.applyAudioParameter(change);
            break;
          case 'localstorage_flag':
            this.applyLocalStorageFlag(change);
            break;
        }
        change.applied = true;
        if (this.onChangeApplied) {
          this.onChangeApplied(change);
        }
      } catch (e) {
        console.warn('[BlinkEventScheduler] Failed to apply change:', change, e);
      }
    }
    this.saveState();
  }

  private applyCssVariable(change: BlinkChange): void {
    const root = document.documentElement;
    const currentValue = getComputedStyle(root).getPropertyValue(change.property).trim();
    if (currentValue && currentValue !== change.blackoutValue) {
      (change as any)._previousValue = currentValue;
    }
    root.style.setProperty(change.property, change.blackoutValue);
  }

  private applyDomAttribute(change: BlinkChange): void {
    const element = document.querySelector(change.target);
    if (element) {
      const currentValue = element.getAttribute(change.property);
      if (currentValue !== null && currentValue !== change.blackoutValue) {
        (change as any)._previousValue = currentValue;
      }
      element.setAttribute(change.property, change.blackoutValue);
    }
  }

  private applyAudioParameter(change: BlinkChange): void {
    if (!this.audioContext) return;

    const node = this.audioNodes.get(change.target);
    if (!node) return;

    const value = parseFloat(change.blackoutValue);

    switch (change.target) {
      case 'masterGain':
        if (node instanceof GainNode) {
          (change as any)._previousValue = node.gain.value.toString();
          node.gain.setTargetAtTime(value, this.audioContext.currentTime, 0.1);
        }
        break;
      case 'lowpassFilter':
        if (node instanceof BiquadFilterNode) {
          (change as any)._previousValue = node.frequency.value.toString();
          node.frequency.setTargetAtTime(value, this.audioContext.currentTime, 0.1);
        }
        break;
      case 'reverb':
      case 'delay':
        if (node instanceof GainNode) {
          (change as any)._previousValue = node.gain.value.toString();
          node.gain.setTargetAtTime(value, this.audioContext.currentTime, 0.1);
        }
        break;
    }
  }

  private applyLocalStorageFlag(change: BlinkChange): void {
    const currentValue = localStorage.getItem(change.property);
    if (currentValue !== null && currentValue !== change.blackoutValue) {
      (change as any)._previousValue = currentValue;
    }
    localStorage.setItem(change.property, change.blackoutValue);
  }

  private revertChanges(changes: BlinkChange[]): BlinkChange[] {
    const persisted: BlinkChange[] = [];

    for (const change of changes) {
      if (!change.applied) continue;

      if (change.revert) {
        this.revertChange(change);
        if (this.onChangeReverted) {
          this.onChangeReverted(change);
        }
      } else {
        persisted.push(change);
      }
    }

    return persisted;
  }

  private revertChange(change: BlinkChange): void {
    try {
      switch (change.type) {
        case 'css_variable':
          this.revertCssVariable(change);
          break;
        case 'dom_attribute':
          this.revertDomAttribute(change);
          break;
        case 'audio_parameter':
          this.revertAudioParameter(change);
          break;
        case 'localstorage_flag':
          this.revertLocalStorageFlag(change);
          break;
      }
      change.applied = false;
    } catch (e) {
      console.warn('[BlinkEventScheduler] Failed to revert change:', change, e);
    }
  }

  private revertCssVariable(change: BlinkChange): void {
    const root = document.documentElement;
    const previousValue = (change as any)._previousValue ?? change.originalValue;
    root.style.setProperty(change.property, previousValue);
  }

  private revertDomAttribute(change: BlinkChange): void {
    const element = document.querySelector(change.target);
    if (element) {
      const previousValue = (change as any)._previousValue ?? change.originalValue;
      if (previousValue === 'false' || previousValue === '') {
        element.removeAttribute(change.property);
      } else {
        element.setAttribute(change.property, previousValue);
      }
    }
  }

  private revertAudioParameter(change: BlinkChange): void {
    if (!this.audioContext) return;

    const node = this.audioNodes.get(change.target);
    if (!node) return;

    const previousValue = parseFloat((change as any)._previousValue ?? change.originalValue);

    switch (change.target) {
      case 'masterGain':
        if (node instanceof GainNode) {
          node.gain.setTargetAtTime(previousValue, this.audioContext.currentTime, 0.5);
        }
        break;
      case 'lowpassFilter':
        if (node instanceof BiquadFilterNode) {
          node.frequency.setTargetAtTime(previousValue, this.audioContext.currentTime, 0.5);
        }
        break;
      case 'reverb':
      case 'delay':
        if (node instanceof GainNode) {
          node.gain.setTargetAtTime(previousValue, this.audioContext.currentTime, 0.5);
        }
        break;
    }
  }

  private revertLocalStorageFlag(change: BlinkChange): void {
    const previousValue = (change as any)._previousValue ?? change.originalValue;
    if (previousValue === 'false') {
      localStorage.removeItem(change.property);
    } else {
      localStorage.setItem(change.property, previousValue);
    }
  }

  private endBlackout(): void {
    const persistedChanges = this.revertChanges(this.state.changes);

    this.state = {
      active: false,
      startTime: 0,
      endTime: 0,
      changes: [],
      scheduledNext: 0,
    };
    this.saveState();

    this.scheduleNextBlackout();

    if (this.onBlackoutEnd) {
      this.onBlackoutEnd(persistedChanges);
    }
  }

  private scheduleVisualIndicators(): void {
    const now = Date.now();
    const duration = this.state.endTime - now;

    const indicatorInterval = Math.max(1000, duration / 20);
    let elapsed = 0;

    const scheduleIndicator = () => {
      elapsed += indicatorInterval;
      if (elapsed >= duration || !this.state.active) return;

      this.triggerVisualGlitch();

      this.scheduler.schedule({
        id: `blink_visual_${now}_${elapsed}`,
        time: now + elapsed,
        callback: scheduleIndicator,
        persist: false,
      });
    };

    scheduleIndicator();
  }

  private triggerVisualGlitch(): void {
    const glitchTypes = [
      () => this.flashScreen(),
      () => this.intensifyScanlines(),
      () => this.flickerUI(),
      () => this.shiftChromaticAberration(),
      () => this.briefNoiseBurst(),
    ];

    const type = glitchTypes[Math.floor(Math.random() * glitchTypes.length)];
    type();
  }

  private flashScreen(): void {
    const overlay = document.getElementById('blink-flash-overlay');
    if (overlay) {
      overlay.style.opacity = '0.3';
      setTimeout(() => {
        overlay.style.opacity = '0';
      }, 50 + Math.random() * 100);
    }
  }

  private intensifyScanlines(): void {
    const root = document.documentElement;
    const current = parseFloat(getComputedStyle(root).getPropertyValue('--scanline-opacity')) || 0.15;
    root.style.setProperty('--scanline-opacity', Math.min(0.8, current + 0.2).toString());
    setTimeout(() => {
      root.style.setProperty('--scanline-opacity', current.toString());
    }, 200 + Math.random() * 300);
  }

  private flickerUI(): void {
    const hud = document.getElementById('hud');
    if (hud) {
      hud.style.opacity = '0.3';
      setTimeout(() => {
        hud.style.opacity = '1';
      }, 50 + Math.random() * 150);
    }
  }

  private shiftChromaticAberration(): void {
    const root = document.documentElement;
    const current = parseFloat(getComputedStyle(root).getPropertyValue('--chromatic-offset')) || 0;
    root.style.setProperty('--chromatic-offset', `${Math.min(5, current + 2)}px`);
    setTimeout(() => {
      root.style.setProperty('--chromatic-offset', `${current}px`);
    }, 100 + Math.random() * 200);
  }

  private briefNoiseBurst(): void {
    const root = document.documentElement;
    const current = parseFloat(getComputedStyle(root).getPropertyValue('--noise-opacity')) || 0.05;
    root.style.setProperty('--noise-opacity', Math.min(0.5, current + 0.2).toString());
    setTimeout(() => {
      root.style.setProperty('--noise-opacity', current.toString());
    }, 100 + Math.random() * 200);
  }

  private handleScheduledEvent(event: ScheduledEvent): void {
    if (event.callback) {
      event.callback();
    }
  }

  getState(): BlackoutState {
    return { ...this.state };
  }

  isBlackoutActive(): boolean {
    return this.state.active;
  }

  getTimeUntilNextBlackout(): number {
    return Math.max(0, this.state.scheduledNext - Date.now());
  }

  getTimeRemainingInBlackout(): number {
    if (!this.state.active) return 0;
    return Math.max(0, this.state.endTime - Date.now());
  }

  forceBlackout(): void {
    if (this.state.active) return;
    this.scheduler.cancelAll();
    this.triggerBlackout();
  }

  cancelBlackout(): void {
    if (!this.state.active) return;

    const persistedChanges = this.revertChanges(this.state.changes);

    this.scheduler.cancelAll();

    this.state = {
      active: false,
      startTime: 0,
      endTime: 0,
      changes: [],
      scheduledNext: 0,
    };
    this.saveState();

    this.scheduleNextBlackout();

    if (this.onBlackoutEnd) {
      this.onBlackoutEnd(persistedChanges);
    }
  }

  destroy(): void {
    this.scheduler.destroy();
  }
}

export function createBlinkEventScheduler(config?: Partial<BlinkEventConfig>): BlinkEventScheduler {
  return new BlinkEventScheduler(config);
}