export interface EngineConfig {
  targetFPS: number;
  autoDegrade: boolean;
  minFPS: number;
}

export class Engine {
  private readonly config: EngineConfig;
  private readonly updateCallbacks: Set<(dt: number, time: number) => void> = new Set();
  private readonly renderCallbacks: Set<(dt: number, time: number) => void> = new Set();
  private lastTime = 0;
  private frameCount = 0;
  private fpsAccumulator = 0;
  private currentFPS = 60;
  private running = false;
  private rafId: number | null = null;
  private degradeLevel = 0;

  constructor(config: Partial<EngineConfig> = {}) {
    this.config = {
      targetFPS: 60,
      autoDegrade: true,
      minFPS: 45,
      ...config,
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastTime = performance.now();
    this.rafId = requestAnimationFrame(this.tick.bind(this));
  }

  stop(): void {
    this.running = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  onUpdate(cb: (dt: number, time: number) => void): () => void {
    this.updateCallbacks.add(cb);
    return () => this.updateCallbacks.delete(cb);
  }

  onRender(cb: (dt: number, time: number) => void): () => void {
    this.renderCallbacks.add(cb);
    return () => this.renderCallbacks.delete(cb);
  }

  private tick(now: number): void {
    if (!this.running) return;

    const dt = Math.min((now - this.lastTime) / 1000, 0.1); // cap at 100ms
    this.lastTime = now;

    // FPS tracking
    this.frameCount++;
    this.fpsAccumulator += dt;
    if (this.fpsAccumulator >= 1.0) {
      this.currentFPS = this.frameCount / this.fpsAccumulator;
      this.frameCount = 0;
      this.fpsAccumulator = 0;
      this.checkAutoDegrade();
    }

    // Update phase
    for (const cb of this.updateCallbacks) {
      try { cb(dt, now); } catch (e) { console.error('Update callback error:', e); }
    }

    // Render phase
    for (const cb of this.renderCallbacks) {
      try { cb(dt, now); } catch (e) { console.error('Render callback error:', e); }
    }

    this.rafId = requestAnimationFrame(this.tick.bind(this));
  }

  private checkAutoDegrade(): void {
    if (!this.config.autoDegrade) return;

    if (this.currentFPS < this.config.minFPS) {
      this.degradeLevel = Math.min(this.degradeLevel + 1, 3);
      this.emitDegradeEvent();
    } else if (this.currentFPS > this.config.targetFPS * 0.95 && this.degradeLevel > 0) {
      this.degradeLevel = Math.max(this.degradeLevel - 1, 0);
      this.emitDegradeEvent();
    }
  }

  private emitDegradeEvent(): void {
    window.dispatchEvent(new CustomEvent('engine:degrade', { detail: { level: this.degradeLevel } }));
  }

  getFPS(): number { return this.currentFPS; }
  getDegradeLevel(): number { return this.degradeLevel; }
  isRunning(): boolean { return this.running; }

  // Degrade helpers for subsystems
  shouldReduceParticles(): boolean { return this.degradeLevel >= 1; }
  shouldReduceCRTResolution(): boolean { return this.degradeLevel >= 2; }
  shouldDisableChromaticAberration(): boolean { return this.degradeLevel >= 3; }
}

export const engine = new Engine();