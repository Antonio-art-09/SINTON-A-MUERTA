export interface TelemetryConfig {
  sampleIntervalMs: number;
  historyLength: number;
  warningThresholds: {
    fps: number;
    frameTimeMs: number;
    audioLatencyMs: number;
    memoryMb: number;
    cpuPercent: number;
  };
  criticalThresholds: {
    fps: number;
    frameTimeMs: number;
    audioLatencyMs: number;
    memoryMb: number;
    cpuPercent: number;
  };
  persistKey: string;
  enabled: boolean;
}

export interface FallbackConfig {
  noMicMode: boolean;
  noNetMode: boolean;
  holdKeyMode: boolean;
  holdKeyCode: string;
  reducedQualityMode: boolean;
  disableShaders: boolean;
  disablePostProcessing: boolean;
  disableJumpscares: boolean;
  disableMinigames: boolean;
  disableVoiceMimicry: boolean;
  disableDialogue: boolean;
}

export interface PerformanceMetrics {
  timestamp: number;
  fps: number;
  frameTimeMs: number;
  audioLatencyMs: number;
  memoryMb: number;
  cpuPercent: number;
  jsHeapSizeMb: number;
  wasmMemoryMb: number;
  gcCount: number;
  gcDurationMs: number;
}

export interface TelemetrySnapshot {
  current: PerformanceMetrics | null;
  average: PerformanceMetrics | null;
  min: PerformanceMetrics | null;
  max: PerformanceMetrics | null;
  warnings: string[];
  critical: string[];
  fallbackActive: boolean;
  fallbackReasons: string[];
}

export interface FallbackState {
  noMicMode: boolean;
  noNetMode: boolean;
  holdKeyMode: boolean;
  reducedQualityMode: boolean;
  degradeLevel: 0 | 1 | 2 | 3;
  activeFlags: string[];
}

const DEFAULT_TELEMETRY_CONFIG: TelemetryConfig = {
  sampleIntervalMs: 1000,
  historyLength: 120,
  warningThresholds: {
    fps: 45,
    frameTimeMs: 22,
    audioLatencyMs: 100,
    memoryMb: 150,
    cpuPercent: 70,
  },
  criticalThresholds: {
    fps: 30,
    frameTimeMs: 33,
    audioLatencyMs: 200,
    memoryMb: 250,
    cpuPercent: 85,
  },
  persistKey: 'sintonia_telemetry',
  enabled: true,
};

const DEFAULT_FALLBACK_CONFIG: FallbackConfig = {
  noMicMode: false,
  noNetMode: false,
  holdKeyMode: false,
  holdKeyCode: 'KeyH',
  reducedQualityMode: false,
  disableShaders: false,
  disablePostProcessing: false,
  disableJumpscares: false,
  disableMinigames: false,
  disableVoiceMimicry: false,
  disableDialogue: false,
};

type MetricKey = keyof Omit<PerformanceMetrics, 'timestamp'>;

function createEmptyMetrics(): PerformanceMetrics {
  return {
    timestamp: 0,
    fps: 60,
    frameTimeMs: 16.67,
    audioLatencyMs: 0,
    memoryMb: 0,
    cpuPercent: 0,
    jsHeapSizeMb: 0,
    wasmMemoryMb: 0,
    gcCount: 0,
    gcDurationMs: 0,
  };
}

function averageMetrics(metrics: PerformanceMetrics[]): PerformanceMetrics {
  if (metrics.length === 0) return createEmptyMetrics();

  const keys: MetricKey[] = [
    'fps', 'frameTimeMs', 'audioLatencyMs', 'memoryMb',
    'cpuPercent', 'jsHeapSizeMb', 'wasmMemoryMb', 'gcCount', 'gcDurationMs'
  ];

  const result = createEmptyMetrics();
  result.timestamp = Date.now();

  for (const key of keys) {
    const sum = metrics.reduce((acc, m) => acc + (m[key] as number), 0);
    (result as any)[key] = sum / metrics.length;
  }

  return result;
}

function minMetrics(metrics: PerformanceMetrics[]): PerformanceMetrics {
  if (metrics.length === 0) return createEmptyMetrics();

  const keys: MetricKey[] = [
    'fps', 'frameTimeMs', 'audioLatencyMs', 'memoryMb',
    'cpuPercent', 'jsHeapSizeMb', 'wasmMemoryMb', 'gcCount', 'gcDurationMs'
  ];

  const result = createEmptyMetrics();
  result.timestamp = Date.now();

  for (const key of keys) {
    const values = metrics.map(m => m[key] as number);
    (result as any)[key] = Math.min(...values);
  }

  return result;
}

function maxMetrics(metrics: PerformanceMetrics[]): PerformanceMetrics {
  if (metrics.length === 0) return createEmptyMetrics();

  const keys: MetricKey[] = [
    'fps', 'frameTimeMs', 'audioLatencyMs', 'memoryMb',
    'cpuPercent', 'jsHeapSizeMb', 'wasmMemoryMb', 'gcCount', 'gcDurationMs'
  ];

  const result = createEmptyMetrics();
  result.timestamp = Date.now();

  for (const key of keys) {
    const values = metrics.map(m => m[key] as number);
    (result as any)[key] = Math.max(...values);
  }

  return result;
}

export class TelemetryAndFallback {
  private telemetryConfig: TelemetryConfig;
  private fallbackConfig: FallbackConfig;
  private metricsHistory: PerformanceMetrics[] = [];
  private samplingInterval: number | null = null;
  private lastFrameTime = 0;
  private frameCount = 0;
  private fpsUpdateTime = 0;
  private currentFps = 60;
  private frameTimeSum = 0;
  private frameTimeSamples = 0;

  private fallbackState: FallbackState = {
    noMicMode: false,
    noNetMode: false,
    holdKeyMode: false,
    reducedQualityMode: false,
    degradeLevel: 0,
    activeFlags: [],
  };

  private onMetricsUpdate: ((metrics: PerformanceMetrics) => void) | null = null;
  private onFallbackChange: ((state: FallbackState) => void) | null = null;
  private onWarning: ((warnings: string[]) => void) | null = null;
  private onCritical: ((critical: string[]) => void) | null = null;

  private performanceObserver: PerformanceObserver | null = null;
  private gcObserver: PerformanceObserver | null = null;
  private holdKeyPressed = false;
  private wasmMemoryBaseline = 0;

  constructor(
    telemetryConfig: Partial<TelemetryConfig> = {},
    fallbackConfig: Partial<FallbackConfig> = {}
  ) {
    this.telemetryConfig = { ...DEFAULT_TELEMETRY_CONFIG, ...telemetryConfig };
    this.fallbackConfig = { ...DEFAULT_FALLBACK_CONFIG, ...fallbackConfig };

    this.loadPersistedState();
    this.setupPerformanceObservers();
    this.setupHoldKeyListener();
  }

  private loadPersistedState(): void {
    try {
      const stored = localStorage.getItem(this.telemetryConfig.persistKey);
      if (stored) {
        const parsed = JSON.parse(stored);
        this.fallbackConfig.noMicMode = parsed.noMicMode ?? false;
        this.fallbackConfig.noNetMode = parsed.noNetMode ?? false;
        this.fallbackConfig.holdKeyMode = parsed.holdKeyMode ?? false;
        this.fallbackConfig.reducedQualityMode = parsed.reducedQualityMode ?? false;
        this.applyFallbackConfig();
      }
    } catch (e) {
      console.warn('[TelemetryAndFallback] Failed to load persisted state:', e);
    }
  }

  private persistState(): void {
    try {
      const state = {
        noMicMode: this.fallbackConfig.noMicMode,
        noNetMode: this.fallbackConfig.noNetMode,
        holdKeyMode: this.fallbackConfig.holdKeyMode,
        reducedQualityMode: this.fallbackConfig.reducedQualityMode,
      };
      localStorage.setItem(this.telemetryConfig.persistKey, JSON.stringify(state));
    } catch (e) {
      console.warn('[TelemetryAndFallback] Failed to persist state:', e);
    }
  }

  private setupPerformanceObservers(): void {
    if (typeof PerformanceObserver === 'undefined') return;

    try {
      this.performanceObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.entryType === 'measure' || entry.entryType === 'navigation') {
            this.processPerformanceEntry(entry);
          }
        }
      });
      this.performanceObserver.observe({ entryTypes: ['measure', 'navigation', 'resource'] });
    } catch (e) {
      console.warn('[TelemetryAndFallback] PerformanceObserver not available:', e);
    }

    try {
      this.gcObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.entryType === 'gc') {
            const gcEntry = entry as any;
            this.metricsHistory[this.metricsHistory.length - 1].gcCount++;
            this.metricsHistory[this.metricsHistory.length - 1].gcDurationMs += gcEntry.duration;
          }
        }
      });
      this.gcObserver.observe({ entryTypes: ['gc'] });
    } catch (e) {
      // GC observation not available in all browsers
    }
  }

  private processPerformanceEntry(entry: PerformanceEntry): void {
    if (entry.entryType === 'navigation') {
      const navEntry = entry as PerformanceNavigationTiming;
      const latency = navEntry.responseStart - navEntry.requestStart;
      if (this.metricsHistory.length > 0) {
        this.metricsHistory[this.metricsHistory.length - 1].audioLatencyMs = latency;
      }
    }
  }

  private setupHoldKeyListener(): void {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === this.fallbackConfig.holdKeyCode) {
        this.holdKeyPressed = true;
        this.setHoldKeyMode(true);
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === this.fallbackConfig.holdKeyCode) {
        this.holdKeyPressed = false;
        this.setHoldKeyMode(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);

    window.addEventListener('blur', () => {
      if (this.holdKeyPressed) {
        this.holdKeyPressed = false;
        this.setHoldKeyMode(false);
      }
    });
  }

  start(): void {
    if (this.samplingInterval !== null) return;

    this.samplingInterval = window.setInterval(() => {
      this.sample();
    }, this.telemetryConfig.sampleIntervalMs);

    this.lastFrameTime = performance.now();
    this.fpsUpdateTime = this.lastFrameTime;
    this.frameCount = 0;

    requestAnimationFrame(this.frameLoop.bind(this));
  }

  stop(): void {
    if (this.samplingInterval !== null) {
      clearInterval(this.samplingInterval);
      this.samplingInterval = null;
    }

    if (this.performanceObserver) {
      this.performanceObserver.disconnect();
      this.performanceObserver = null;
    }

    if (this.gcObserver) {
      this.gcObserver.disconnect();
      this.gcObserver = null;
    }
  }

  private frameLoop = (time: number): void => {
    const dt = time - this.lastFrameTime;
    this.lastFrameTime = time;

    this.frameCount++;
    this.frameTimeSum += dt;
    this.frameTimeSamples++;

    if (time - this.fpsUpdateTime >= 1000) {
      this.currentFps = this.frameCount;
      this.frameCount = 0;
      this.fpsUpdateTime = time;
    }

    requestAnimationFrame(this.frameLoop);
  };

  recordFrameTime(frameTimeMs: number): void {
    this.frameTimeSum += frameTimeMs;
    this.frameTimeSamples++;
  }

  sample(): void {
    const now = performance.now();

    const memory = (performance as any).memory;
    let jsHeapSizeMb = 0;
    if (memory) {
      jsHeapSizeMb = memory.usedJSHeapSize / (1024 * 1024);
    }

    let wasmMemoryMb = 0;
    if (typeof WebAssembly !== 'undefined' && (WebAssembly as any).memory) {
      wasmMemoryMb = (WebAssembly as any).memory.buffer.byteLength / (1024 * 1024) - this.wasmMemoryBaseline;
      if (wasmMemoryMb < 0) wasmMemoryMb = 0;
    }

    const metrics: PerformanceMetrics = {
      timestamp: Date.now(),
      fps: this.currentFps,
      frameTimeMs: this.frameTimeSamples > 0 ? this.frameTimeSum / this.frameTimeSamples : 16.67,
      audioLatencyMs: 0,
      memoryMb: jsHeapSizeMb + wasmMemoryMb,
      cpuPercent: this.estimateCpuPercent(),
      jsHeapSizeMb,
      wasmMemoryMb,
      gcCount: 0,
      gcDurationMs: 0,
    };

    this.frameTimeSum = 0;
    this.frameTimeSamples = 0;

    this.metricsHistory.push(metrics);
    if (this.metricsHistory.length > this.telemetryConfig.historyLength) {
      this.metricsHistory.shift();
    }

    this.checkThresholds(metrics);

    if (this.onMetricsUpdate) {
      this.onMetricsUpdate(metrics);
    }
  }

  private estimateCpuPercent(): number {
    if (this.metricsHistory.length < 2) return 0;

    const recent = this.metricsHistory.slice(-10);
    const avgFrameTime = recent.reduce((sum, m) => sum + m.frameTimeMs, 0) / recent.length;
    const cpuEstimate = Math.min(100, (avgFrameTime / 16.67) * 100);
    return cpuEstimate;
  }

  private checkThresholds(metrics: PerformanceMetrics): void {
    const warnings: string[] = [];
    const critical: string[] = [];

    if (metrics.fps < this.telemetryConfig.warningThresholds.fps) {
      warnings.push(`Low FPS: ${metrics.fps}`);
    }
    if (metrics.frameTimeMs > this.telemetryConfig.warningThresholds.frameTimeMs) {
      warnings.push(`High frame time: ${metrics.frameTimeMs.toFixed(1)}ms`);
    }
    if (metrics.audioLatencyMs > this.telemetryConfig.warningThresholds.audioLatencyMs) {
      warnings.push(`High audio latency: ${metrics.audioLatencyMs.toFixed(1)}ms`);
    }
    if (metrics.memoryMb > this.telemetryConfig.warningThresholds.memoryMb) {
      warnings.push(`High memory: ${metrics.memoryMb.toFixed(1)}MB`);
    }
    if (metrics.cpuPercent > this.telemetryConfig.warningThresholds.cpuPercent) {
      warnings.push(`High CPU: ${metrics.cpuPercent.toFixed(1)}%`);
    }

    if (metrics.fps < this.telemetryConfig.criticalThresholds.fps) {
      critical.push(`Critical FPS: ${metrics.fps}`);
    }
    if (metrics.frameTimeMs > this.telemetryConfig.criticalThresholds.frameTimeMs) {
      critical.push(`Critical frame time: ${metrics.frameTimeMs.toFixed(1)}ms`);
    }
    if (metrics.audioLatencyMs > this.telemetryConfig.criticalThresholds.audioLatencyMs) {
      critical.push(`Critical audio latency: ${metrics.audioLatencyMs.toFixed(1)}ms`);
    }
    if (metrics.memoryMb > this.telemetryConfig.criticalThresholds.memoryMb) {
      critical.push(`Critical memory: ${metrics.memoryMb.toFixed(1)}MB`);
    }
    if (metrics.cpuPercent > this.telemetryConfig.criticalThresholds.cpuPercent) {
      critical.push(`Critical CPU: ${metrics.cpuPercent.toFixed(1)}%`);
    }

    if (warnings.length > 0 && this.onWarning) {
      this.onWarning(warnings);
    }
    if (critical.length > 0 && this.onCritical) {
      this.onCritical(critical);
    }

    this.autoDegrade(metrics, critical.length > 0);
  }

  private autoDegrade(metrics: PerformanceMetrics, isCritical: boolean): void {
    let newLevel = this.fallbackState.degradeLevel;

    if (isCritical) {
      newLevel = Math.min(3, newLevel + 1);
    } else if (metrics.fps < this.telemetryConfig.warningThresholds.fps ||
               metrics.memoryMb > this.telemetryConfig.warningThresholds.memoryMb) {
      newLevel = Math.min(3, newLevel + (Math.random() < 0.3 ? 1 : 0));
    } else if (metrics.fps > 55 && metrics.memoryMb < 100 && newLevel > 0) {
      newLevel = Math.max(0, newLevel - 1);
    }

    if (newLevel !== this.fallbackState.degradeLevel) {
      this.setDegradeLevel(newLevel);
    }
  }

  private applyDegradeLevel(level: number): void {
    this.fallbackConfig.disableShaders = level >= 1;
    this.fallbackConfig.disablePostProcessing = level >= 1;
    this.fallbackConfig.disableJumpscares = level >= 2;
    this.fallbackConfig.disableMinigames = level >= 2;
    this.fallbackConfig.disableVoiceMimicry = level >= 3;
    this.fallbackConfig.disableDialogue = level >= 3;
    this.fallbackConfig.reducedQualityMode = level >= 1;

    const flags: string[] = [];
    if (this.fallbackConfig.disableShaders) flags.push('no_shaders');
    if (this.fallbackConfig.disablePostProcessing) flags.push('no_postprocessing');
    if (this.fallbackConfig.disableJumpscares) flags.push('no_jumpscares');
    if (this.fallbackConfig.disableMinigames) flags.push('no_minigames');
    if (this.fallbackConfig.disableVoiceMimicry) flags.push('no_voice_mimicry');
    if (this.fallbackConfig.disableDialogue) flags.push('no_dialogue');
    if (this.fallbackConfig.reducedQualityMode) flags.push('reduced_quality');

    this.fallbackState.activeFlags = flags;
    this.fallbackState.reducedQualityMode = this.fallbackConfig.reducedQualityMode;
  }

  setDegradeLevel(level: 0 | 1 | 2 | 3): void {
    this.fallbackState.degradeLevel = level;
    this.applyDegradeLevel(level);

    if (this.onFallbackChange) {
      this.onFallbackChange({ ...this.fallbackState });
    }
  }

  setNoMicMode(enabled: boolean): void {
    this.fallbackConfig.noMicMode = enabled;
    this.fallbackState.noMicMode = enabled;
    this.persistState();
    this.notifyFallbackChange();
  }

  setNoNetMode(enabled: boolean): void {
    this.fallbackConfig.noNetMode = enabled;
    this.fallbackState.noNetMode = enabled;
    this.persistState();
    this.notifyFallbackChange();
  }

  setHoldKeyMode(enabled: boolean): void {
    this.fallbackConfig.holdKeyMode = enabled;
    this.fallbackState.holdKeyMode = enabled;
    this.persistState();
    this.notifyFallbackChange();
  }

  setReducedQualityMode(enabled: boolean): void {
    this.fallbackConfig.reducedQualityMode = enabled;
    this.fallbackState.reducedQualityMode = enabled;
    this.persistState();
    this.applyDegradeLevel(this.fallbackState.degradeLevel);
    this.notifyFallbackChange();
  }

  private applyFallbackConfig(): void {
    this.fallbackState.noMicMode = this.fallbackConfig.noMicMode;
    this.fallbackState.noNetMode = this.fallbackConfig.noNetMode;
    this.fallbackState.holdKeyMode = this.fallbackConfig.holdKeyMode;
    this.fallbackState.reducedQualityMode = this.fallbackConfig.reducedQualityMode;
    this.applyDegradeLevel(this.fallbackState.degradeLevel);
  }

  private notifyFallbackChange(): void {
    if (this.onFallbackChange) {
      this.onFallbackChange({ ...this.fallbackState });
    }
  }

  onMetricsUpdateCallback(cb: (metrics: PerformanceMetrics) => void): void {
    this.onMetricsUpdate = cb;
  }

  onFallbackChangeCallback(cb: (state: FallbackState) => void): void {
    this.onFallbackChange = cb;
  }

  onWarningCallback(cb: (warnings: string[]) => void): void {
    this.onWarning = cb;
  }

  onCriticalCallback(cb: (critical: string[]) => void): void {
    this.onCritical = cb;
  }

  getSnapshot(): TelemetrySnapshot {
    const current = this.metricsHistory[this.metricsHistory.length - 1] || null;
    const average = averageMetrics(this.metricsHistory);
    const min = minMetrics(this.metricsHistory);
    const max = maxMetrics(this.metricsHistory);

    const warnings: string[] = [];
    const critical: string[] = [];

    if (current) {
      if (current.fps < this.telemetryConfig.warningThresholds.fps) warnings.push(`Low FPS: ${current.fps}`);
      if (current.frameTimeMs > this.telemetryConfig.warningThresholds.frameTimeMs) warnings.push(`High frame time: ${current.frameTimeMs.toFixed(1)}ms`);
      if (current.audioLatencyMs > this.telemetryConfig.warningThresholds.audioLatencyMs) warnings.push(`High audio latency: ${current.audioLatencyMs.toFixed(1)}ms`);
      if (current.memoryMb > this.telemetryConfig.warningThresholds.memoryMb) warnings.push(`High memory: ${current.memoryMb.toFixed(1)}MB`);
      if (current.cpuPercent > this.telemetryConfig.warningThresholds.cpuPercent) warnings.push(`High CPU: ${current.cpuPercent.toFixed(1)}%`);

      if (current.fps < this.telemetryConfig.criticalThresholds.fps) critical.push(`Critical FPS: ${current.fps}`);
      if (current.frameTimeMs > this.telemetryConfig.criticalThresholds.frameTimeMs) critical.push(`Critical frame time: ${current.frameTimeMs.toFixed(1)}ms`);
      if (current.audioLatencyMs > this.telemetryConfig.criticalThresholds.audioLatencyMs) critical.push(`Critical audio latency: ${current.audioLatencyMs.toFixed(1)}ms`);
      if (current.memoryMb > this.telemetryConfig.criticalThresholds.memoryMb) critical.push(`Critical memory: ${current.memoryMb.toFixed(1)}MB`);
      if (current.cpuPercent > this.telemetryConfig.criticalThresholds.cpuPercent) critical.push(`Critical CPU: ${current.cpuPercent.toFixed(1)}%`);
    }

    return {
      current,
      average,
      min,
      max,
      warnings,
      critical,
      fallbackActive: this.fallbackState.degradeLevel > 0 ||
                      this.fallbackState.noMicMode ||
                      this.fallbackState.noNetMode ||
                      this.fallbackState.holdKeyMode,
      fallbackReasons: this.fallbackState.activeFlags,
    };
  }

  getFallbackState(): FallbackState {
    return { ...this.fallbackState };
  }

  getMetricsHistory(): PerformanceMetrics[] {
    return [...this.metricsHistory];
  }

  exportTelemetry(): string {
    return JSON.stringify({
      config: this.telemetryConfig,
      fallbackConfig: this.fallbackConfig,
      history: this.metricsHistory,
      snapshot: this.getSnapshot(),
    }, null, 2);
  }

  setWasmMemoryBaseline(bytes: number): void {
    this.wasmMemoryBaseline = bytes / (1024 * 1024);
  }

  isHoldKeyPressed(): boolean {
    return this.holdKeyPressed;
  }

  destroy(): void {
    this.stop();
  }
}

export function createTelemetryAndFallback(
  telemetryConfig?: Partial<TelemetryConfig>,
  fallbackConfig?: Partial<FallbackConfig>
): TelemetryAndFallback {
  return new TelemetryAndFallback(telemetryConfig, fallbackConfig);
}