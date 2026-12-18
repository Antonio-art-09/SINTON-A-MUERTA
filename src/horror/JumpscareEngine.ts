import { Pool } from '@core/Pool';

export type JumpscareType =
  | 'visual_flash'
  | 'audio_scream'
  | 'ui_corruption'
  | 'fullscreen_entity'
  | 'mic_feedback'
  | 'desktop_glitch'
  | 'fake_crash'
  | 'audio_cut';

export interface JumpscareConfig {
  type: JumpscareType;
  intensity: number;        // 0-1
  duration: number;         // ms
  shakeMagnitude: number;   // screen shake
  chromaticAberration: number;
  noiseAmount: number;
  volume: number;           // audio volume
  pitch: number;            // audio pitch
  allowDuringMinigame: boolean;
  allowDuringBlackout: boolean;
  cooldown: number;         // ms
}

export interface JumpscareInstance {
  id: string;
  config: JumpscareConfig;
  startTime: number;
  endTime: number;
  isActive: boolean;
  cleanup: () => void;
}

const JUMPSCARE_CONFIGS: Record<JumpscareType, Omit<JumpscareConfig, 'intensity'>> = {
  visual_flash: {
    type: 'visual_flash',
    duration: 150,
    shakeMagnitude: 0,
    chromaticAberration: 0,
    noiseAmount: 0,
    volume: 0.3,
    pitch: 1.0,
    allowDuringMinigame: false,
    allowDuringBlackout: true,
    cooldown: 30000,
  },
  audio_scream: {
    type: 'audio_scream',
    duration: 800,
    shakeMagnitude: 5,
    chromaticAberration: 0.3,
    noiseAmount: 0.4,
    volume: 0.8,
    pitch: 0.8 + Math.random() * 0.4,
    allowDuringMinigame: false,
    allowDuringBlackout: true,
    cooldown: 45000,
  },
  ui_corruption: {
    type: 'ui_corruption',
    duration: 2000,
    shakeMagnitude: 2,
    chromaticAberration: 0.5,
    noiseAmount: 0.6,
    volume: 0.4,
    pitch: 1.0,
    allowDuringMinigame: false,
    allowDuringBlackout: true,
    cooldown: 60000,
  },
  fullscreen_entity: {
    type: 'fullscreen_entity',
    duration: 1200,
    shakeMagnitude: 15,
    chromaticAberration: 0.8,
    noiseAmount: 0.8,
    volume: 1.0,
    pitch: 0.7,
    allowDuringMinigame: false,
    allowDuringBlackout: false,
    cooldown: 90000,
  },
  mic_feedback: {
    type: 'mic_feedback',
    duration: 1500,
    shakeMagnitude: 8,
    chromaticAberration: 0.4,
    noiseAmount: 0.5,
    volume: 0.9,
    pitch: 1.2,
    allowDuringMinigame: true,
    allowDuringBlackout: true,
    cooldown: 40000,
  },
  desktop_glitch: {
    type: 'desktop_glitch',
    duration: 3000,
    shakeMagnitude: 3,
    chromaticAberration: 0.6,
    noiseAmount: 0.7,
    volume: 0.5,
    pitch: 1.0,
    allowDuringMinigame: false,
    allowDuringBlackout: true,
    cooldown: 60000,
  },
  fake_crash: {
    type: 'fake_crash',
    duration: 2500,
    shakeMagnitude: 0,
    chromaticAberration: 0,
    noiseAmount: 0,
    volume: 0.6,
    pitch: 0.5,
    allowDuringMinigame: false,
    allowDuringBlackout: false,
    cooldown: 120000,
  },
  audio_cut: {
    type: 'audio_cut',
    duration: 500,
    shakeMagnitude: 0,
    chromaticAberration: 0,
    noiseAmount: 0,
    volume: 0,  // silence
    pitch: 1.0,
    allowDuringMinigame: true,
    allowDuringBlackout: true,
    cooldown: 30000,
  },
};

interface PooledJumpscare {
  element: HTMLElement | null;
  audioNode: AudioBufferSourceNode | null;
  gainNode: GainNode | null;
  filterNode: BiquadFilterNode | null;
  animationFrame: number | null;
  startTime: number;
  config: JumpscareConfig | null;
  onComplete: (() => void) | null;
}

export class JumpscareEngine {
  private readonly audioContext: AudioContext;
  private readonly pool: Pool<PooledJumpscare>;
  private readonly masterGain: GainNode;
  private activeJumpscares: Map<string, JumpscareInstance> = new Map();
  private lastTriggerTime: Map<JumpscareType, number> = new Map();
  private screenshakeOffset = { x: 0, y: 0 };
  private screenshakeDecay = 0;
  private chromaticAberrationAmount = 0;
  private noiseAmount = 0;
  private isMinigameActive = false;
  private isBlackoutActive = false;
  private entityImage: HTMLImageElement | null = null;
  private glitchCanvas: HTMLCanvasElement | null = null;
  private glitchCtx: CanvasRenderingContext2D | null = null;
  private audioBuffers: Map<string, AudioBuffer> = new Map();
  private pendingPreload: Promise<void> | null = null;

  // Callbacks for visual effects
  onScreenshake: (x: number, y: number) => void = () => { };
  onChromaticAberration: (amount: number) => void = () => { };
  onNoise: (amount: number) => void = () => { };
  onUICorruption: (intensity: number) => void = () => { };
  onFullscreenEntity: (show: boolean, imageUrl?: string) => void = () => { };
  onFakeCrash: (show: boolean) => void = () => { };
  onAudioCut: (cut: boolean) => void = () => { };
  onDesktopGlitch: (intensity: number) => void = () => { };

  constructor(audioContext: AudioContext) {
    this.audioContext = audioContext;

    // Master gain for jumpscare audio
    this.masterGain = this.audioContext.createGain();
    this.masterGain.gain.value = 1.0;
    this.masterGain.connect(this.audioContext.destination);

    // Object pool for jumpscare instances
    this.pool = new Pool<PooledJumpscare>(
      () => ({
        element: null,
        audioNode: null,
        gainNode: null,
        filterNode: null,
        animationFrame: null,
        startTime: 0,
        config: null,
        onComplete: null,
      }),
      (item) => this.resetPooledItem(item),
      4,  // initial
      8   // max
    );

    // Preload audio assets
    this.pendingPreload = this.preloadAudioAssets();

    // Create entity image placeholder
    this.createEntityImage();

    // Create glitch canvas for desktop_glitch effect
    this.createGlitchCanvas();
  }

  private async preloadAudioAssets(): Promise<void> {
    // Generate procedural audio buffers for different jumpscare types
    const sampleRate = this.audioContext.sampleRate;

    // Scream buffer
    this.audioBuffers.set('scream', this.generateScreamBuffer(sampleRate, 1.5));

    // Feedback buffer
    this.audioBuffers.set('feedback', this.generateFeedbackBuffer(sampleRate, 2.0));

    // Glitch buffer
    this.audioBuffers.set('glitch', this.generateGlitchBuffer(sampleRate, 1.0));

    // Crash buffer (Windows error sound style)
    this.audioBuffers.set('crash', this.generateCrashBuffer(sampleRate, 1.0));

    // Flash buffer (sharp click)
    this.audioBuffers.set('flash', this.generateClickBuffer(sampleRate, 0.1));
  }

  private generateScreamBuffer(sampleRate: number, duration: number): AudioBuffer {
    const buffer = this.audioContext.createBuffer(1, sampleRate * duration, sampleRate);
    const data = buffer.getChannelData(0);

    for (let i = 0; i < data.length; i++) {
      const t = i / sampleRate;
      // Harsh scream: multiple detuned oscillators + noise
      const freq1 = 800 + Math.sin(t * 20) * 200;
      const freq2 = 1200 + Math.sin(t * 15) * 300;
      const osc1 = Math.sin(2 * Math.PI * freq1 * t);
      const osc2 = Math.sin(2 * Math.PI * freq2 * t) * 0.7;
      const noise = (Math.random() * 2 - 1) * 0.3 * Math.exp(-t * 2);
      const envelope = Math.exp(-t * 1.5) * (1 - Math.exp(-t * 50));
      data[i] = (osc1 + osc2 + noise) * envelope * 0.5;
    }

    return buffer;
  }

  private generateFeedbackBuffer(sampleRate: number, duration: number): AudioBuffer {
    const buffer = this.audioContext.createBuffer(1, sampleRate * duration, sampleRate);
    const data = buffer.getChannelData(0);

    for (let i = 0; i < data.length; i++) {
      const t = i / sampleRate;
      // Microphone feedback: rising frequency with harmonics
      const baseFreq = 2000 + t * 3000;
      let sample = 0;
      for (let h = 1; h <= 5; h++) {
        sample += Math.sin(2 * Math.PI * baseFreq * h * t) / h;
      }
      const noise = (Math.random() * 2 - 1) * 0.2;
      const envelope = Math.min(1, t * 10) * Math.exp(-t * 0.8);
      data[i] = (sample + noise) * envelope * 0.3;
    }

    return buffer;
  }

  private generateGlitchBuffer(sampleRate: number, duration: number): AudioBuffer {
    const buffer = this.audioContext.createBuffer(1, sampleRate * duration, sampleRate);
    const data = buffer.getChannelData(0);

    for (let i = 0; i < data.length; i++) {
      const t = i / sampleRate;
      // Digital glitch: bitcrushed noise bursts
      const burst = Math.floor(t * 30) % 2 === 0;
      if (burst) {
        data[i] = (Math.random() * 2 - 1) * 0.4 * Math.exp(-(t % (1/30)) * 100);
      } else {
        data[i] = 0;
      }
    }

    return buffer;
  }

  private generateCrashBuffer(sampleRate: number, duration: number): AudioBuffer {
    const buffer = this.audioContext.createBuffer(1, sampleRate * duration, sampleRate);
    const data = buffer.getChannelData(0);

    // Windows-style critical stop: three descending tones
    const tones = [800, 600, 400];
    const toneDuration = duration / tones.length;

    for (let i = 0; i < data.length; i++) {
      const t = i / sampleRate;
      const toneIndex = Math.floor(t / toneDuration);
      if (toneIndex >= tones.length) { data[i] = 0; continue; }

      const freq = tones[toneIndex];
      const toneT = t - toneIndex * toneDuration;
      const envelope = Math.exp(-toneT * 10) * (1 - Math.exp(-toneT * 100));
      data[i] = Math.sin(2 * Math.PI * freq * toneT) * envelope * 0.4;
    }

    return buffer;
  }

  private generateClickBuffer(sampleRate: number, duration: number): AudioBuffer {
    const buffer = this.audioContext.createBuffer(1, sampleRate * duration, sampleRate);
    const data = buffer.getChannelData(0);

    for (let i = 0; i < data.length; i++) {
      const t = i / sampleRate;
      // Sharp impulse
      data[i] = Math.exp(-t * 500) * (Math.random() * 2 - 1) * 0.5;
    }

    return buffer;
  }

  private createEntityImage(): void {
    this.entityImage = new Image();
    // Create a procedural "entity" - distorted face silhouette
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext('2d')!;

    // Draw distorted face
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, 512, 512);

    // Eyes - glowing, asymmetric
    const eyeY = 200;
    ctx.fillStyle = '#ff0000';
    ctx.beginPath();
    ctx.ellipse(180, eyeY, 40, 60, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(330, eyeY + 20, 30, 50, 0.3, 0, Math.PI * 2);
    ctx.fill();

    // Mouth - wide, jagged
    ctx.fillStyle = '#330000';
    ctx.beginPath();
    ctx.moveTo(150, 350);
    for (let x = 150; x <= 360; x += 10) {
      ctx.lineTo(x, 350 + Math.sin(x * 0.1) * 20 + (Math.random() - 0.5) * 10);
    }
    ctx.lineTo(360, 400);
    ctx.lineTo(150, 400);
    ctx.closePath();
    ctx.fill();

    // Static noise overlay
    for (let i = 0; i < 5000; i++) {
      ctx.fillStyle = `rgba(255,0,0,${Math.random() * 0.1})`;
      ctx.fillRect(Math.random() * 512, Math.random() * 512, 2, 2);
    }

    this.entityImage.src = canvas.toDataURL('image/png');
  }

  private createGlitchCanvas(): void {
    this.glitchCanvas = document.createElement('canvas');
    this.glitchCanvas.width = window.innerWidth;
    this.glitchCanvas.height = window.innerHeight;
    this.glitchCanvas.style.position = 'fixed';
    this.glitchCanvas.style.top = '0';
    this.glitchCanvas.style.left = '0';
    this.glitchCanvas.style.width = '100%';
    this.glitchCanvas.style.height = '100%';
    this.glitchCanvas.style.pointerEvents = 'none';
    this.glitchCanvas.style.zIndex = '9999';
    this.glitchCanvas.style.opacity = '0';
    this.glitchCtx = this.glitchCanvas.getContext('2d')!;
    document.body.appendChild(this.glitchCanvas);
  }

  private resetPooledItem(item: PooledJumpscare): void {
    if (item.audioNode) {
      try { item.audioNode.stop(); } catch { }
      item.audioNode.disconnect();
      item.audioNode = null;
    }
    if (item.gainNode) {
      item.gainNode.disconnect();
      item.gainNode = null;
    }
    if (item.filterNode) {
      item.filterNode.disconnect();
      item.filterNode = null;
    }
    if (item.animationFrame) {
      cancelAnimationFrame(item.animationFrame);
      item.animationFrame = null;
    }
    if (item.element && item.element.parentNode) {
      item.element.parentNode.removeChild(item.element);
      item.element = null;
    }
    item.config = null;
    item.onComplete = null;
  }

  // Main trigger method
  async trigger(type: JumpscareType, intensity: number = 1): Promise<JumpscareInstance | null> {
    await this.pendingPreload; // Wait for audio preload

    const now = performance.now();
    const lastTime = this.lastTriggerTime.get(type) || 0;
    const baseConfig = JUMPSCARE_CONFIGS[type];
    const cooldown = baseConfig.cooldown;

    // Check cooldown
    if (now - lastTime < cooldown) {
      return null;
    }

    // Check state restrictions
    if (this.isMinigameActive && !baseConfig.allowDuringMinigame) {
      return null;
    }
    if (this.isBlackoutActive && !baseConfig.allowDuringBlackout) {
      return null;
    }

    // Build config with intensity scaling
    const config: JumpscareConfig = {
      ...baseConfig,
      intensity: Math.max(0, Math.min(1, intensity)),
      duration: baseConfig.duration * (0.8 + intensity * 0.4),
      shakeMagnitude: baseConfig.shakeMagnitude * intensity,
      chromaticAberration: baseConfig.chromaticAberration * intensity,
      noiseAmount: baseConfig.noiseAmount * intensity,
      volume: baseConfig.volume * intensity,
      pitch: baseConfig.pitch,
    };

    this.lastTriggerTime.set(type, now);

    // Acquire pooled instance
    const pooled = this.pool.acquire();
    pooled.config = config;
    pooled.startTime = now;

    // Execute jumpscare based on type
    const cleanup = await this.executeJumpscare(type, config, pooled);

    const instance: JumpscareInstance = {
      id: `jumpscare_${type}_${now}`,
      config,
      startTime: now,
      endTime: now + config.duration,
      isActive: true,
      cleanup: () => {
        cleanup();
        this.pool.release(pooled);
        this.activeJumpscares.delete(instance.id);
      },
    };

    this.activeJumpscares.set(instance.id, instance);

    // Auto-cleanup
    setTimeout(() => {
      if (instance.isActive) {
        instance.cleanup();
      }
    }, config.duration + 500);

    return instance;
  }

  private async executeJumpscare(type: JumpscareType, config: JumpscareConfig, pooled: PooledJumpscare): Promise<() => void> {
    const cleanups: (() => void)[] = [];

    switch (type) {
      case 'visual_flash':
        cleanups.push(this.executeVisualFlash(config));
        cleanups.push(this.playAudio('flash', config));
        break;

      case 'audio_scream':
        cleanups.push(this.executeAudioScream(config));
        cleanups.push(this.playAudio('scream', config));
        break;

      case 'ui_corruption':
        cleanups.push(this.executeUICorruption(config));
        cleanups.push(this.playAudio('glitch', config));
        break;

      case 'fullscreen_entity':
        cleanups.push(this.executeFullscreenEntity(config));
        cleanups.push(this.playAudio('scream', config));
        break;

      case 'mic_feedback':
        cleanups.push(this.executeMicFeedback(config));
        cleanups.push(this.playAudio('feedback', config));
        break;

      case 'desktop_glitch':
        cleanups.push(this.executeDesktopGlitch(config));
        cleanups.push(this.playAudio('glitch', config));
        break;

      case 'fake_crash':
        cleanups.push(this.executeFakeCrash(config));
        cleanups.push(this.playAudio('crash', config));
        break;

      case 'audio_cut':
        cleanups.push(this.executeAudioCut(config));
        break;
    }

    // Screen shake
    if (config.shakeMagnitude > 0) {
      cleanups.push(this.executeScreenShake(config));
    }

    // Chromatic aberration
    if (config.chromaticAberration > 0) {
      cleanups.push(this.executeChromaticAberration(config));
    }

    // Noise
    if (config.noiseAmount > 0) {
      cleanups.push(this.executeNoise(config));
    }

    return () => {
      for (const cleanup of cleanups) {
        try { cleanup(); } catch { }
      }
    };
  }

  // Individual effect implementations
  private executeVisualFlash(config: JumpscareConfig): () => void {
    const flash = document.createElement('div');
    flash.style.cssText = `
      position: fixed; top: 0; left: 0; width: 100%; height: 100%;
      background: white; opacity: 0; pointer-events: none; z-index: 10000;
      transition: opacity 0ms;
    `;
    document.body.appendChild(flash);

    // Instant flash
    flash.style.opacity = String(0.8 * config.intensity);
    requestAnimationFrame(() => {
      flash.style.transition = `opacity ${config.duration}ms ease-out`;
      flash.style.opacity = '0';
    });

    return () => {
      flash.style.transition = 'opacity 100ms ease-out';
      flash.style.opacity = '0';
      setTimeout(() => flash.remove(), 100);
    };
  }

  private executeAudioScream(config: JumpscareConfig): () => void {
    // Screen shake handled separately
    return () => { };
  }

  private executeUICorruption(config: JumpscareConfig): () => void {
    this.onUICorruption(config.intensity);

    const styleSheet = document.createElement('style');
    styleSheet.textContent = `
      * { animation: ui-corrupt ${config.duration}ms ease-out forwards !important; }
      @keyframes ui-corrupt {
        0% { transform: translate(0,0) scale(1); filter: none; }
        25% { transform: translate(${5*config.intensity}px, ${-3*config.intensity}px) scale(${1+0.02*config.intensity}); filter: hue-rotate(${90*config.intensity}deg) contrast(${1+0.5*config.intensity}); }
        50% { transform: translate(${-4*config.intensity}px, ${4*config.intensity}px) scale(${1-0.01*config.intensity}); filter: hue-rotate(${-60*config.intensity}deg) saturate(${2*config.intensity}); }
        75% { transform: translate(${3*config.intensity}px, ${-2*config.intensity}px); filter: invert(${0.1*config.intensity}) sepia(${0.5*config.intensity}); }
        100% { transform: translate(0,0) scale(1); filter: none; }
      }
    `;
    document.head.appendChild(styleSheet);

    return () => {
      this.onUICorruption(0);
      styleSheet.remove();
    };
  }

  private executeFullscreenEntity(config: JumpscareConfig): () => void {
    this.onFullscreenEntity(true, this.entityImage?.src);

    const overlay = document.createElement('div');
    overlay.style.cssText = `
      position: fixed; top: 0; left: 0; width: 100%; height: 100%;
      background: radial-gradient(ellipse at center, transparent 0%, #000 70%);
      display: flex; align-items: center; justify-content: center;
      pointer-events: none; z-index: 10001; opacity: 0;
      transition: opacity ${Math.min(100, config.duration * 0.1)}ms ease-in;
    `;

    const img = document.createElement('img');
    img.src = this.entityImage!.src;
    img.style.cssText = `
      max-width: 80%; max-height: 80%;
      filter: contrast(2) brightness(0.5) hue-rotate(0deg) saturate(3);
      animation: entity-pulse ${config.duration}ms ease-out;
      transform: scale(0.5);
    `;

    const style = document.createElement('style');
    style.textContent = `
      @keyframes entity-pulse {
        0% { transform: scale(0.5) rotate(-2deg); filter: contrast(2) brightness(0.5) hue-rotate(0deg) saturate(3); }
        20% { transform: scale(1.1) rotate(1deg); filter: contrast(3) brightness(1) hue-rotate(30deg) saturate(5); }
        40% { transform: scale(0.9) rotate(-1deg); filter: contrast(2.5) brightness(0.8) hue-rotate(-20deg) saturate(4); }
        100% { transform: scale(1) rotate(0deg); filter: contrast(2) brightness(0.5) hue-rotate(0deg) saturate(3); }
      }
    `;
    document.head.appendChild(style);

    overlay.appendChild(img);
    document.body.appendChild(overlay);

    requestAnimationFrame(() => {
      overlay.style.opacity = '1';
    });

    return () => {
      overlay.style.transition = `opacity ${Math.min(200, config.duration * 0.2)}ms ease-out`;
      overlay.style.opacity = '0';
      this.onFullscreenEntity(false);
      setTimeout(() => {
        overlay.remove();
        style.remove();
      }, 300);
    };
  }

  private executeMicFeedback(config: JumpscareConfig): () => void {
    // Visual indicator of mic feedback
    const indicator = document.createElement('div');
    indicator.style.cssText = `
      position: fixed; bottom: 20px; right: 20px; width: 60px; height: 60px;
      border-radius: 50%; background: radial-gradient(circle, #ff0000, #800000);
      box-shadow: 0 0 ${30*config.intensity}px ${10*config.intensity}px rgba(255,0,0,0.8);
      animation: feedback-pulse ${config.duration}ms ease-out;
      z-index: 10000; pointer-events: none; opacity: 0;
    `;

    const style = document.createElement('style');
    style.textContent = `
      @keyframes feedback-pulse {
        0% { transform: scale(0); opacity: 0; }
        10% { transform: scale(1.2); opacity: 1; }
        100% { transform: scale(1); opacity: 1; }
      }
    `;
    document.head.appendChild(style);
    document.body.appendChild(indicator);

    return () => {
      indicator.style.transition = 'opacity 200ms ease-out';
      indicator.style.opacity = '0';
      setTimeout(() => {
        indicator.remove();
        style.remove();
      }, 200);
    };
  }

  private executeDesktopGlitch(config: JumpscareConfig): () => void {
    if (!this.glitchCanvas || !this.glitchCtx) return () => { };

    this.glitchCanvas.style.opacity = '1';
    this.onDesktopGlitch(config.intensity);

    const duration = config.duration;
    const startTime = performance.now();

    const animate = () => {
      const elapsed = performance.now() - startTime;
      const progress = elapsed / duration;

      if (progress >= 1) {
        this.glitchCanvas!.style.opacity = '0';
        this.onDesktopGlitch(0);
        return;
      }

      this.renderGlitchFrame(progress, config.intensity);
      pooled.animationFrame = requestAnimationFrame(animate);
    };

    const pooled = this.pool.acquire(); // Hack: use a pooled item for animation frame
    animate();

    return () => {
      if (pooled.animationFrame) {
        cancelAnimationFrame(pooled.animationFrame);
      }
      this.glitchCanvas!.style.opacity = '0';
      this.onDesktopGlitch(0);
      this.pool.release(pooled);
    };
  }

  private renderGlitchFrame(progress: number, intensity: number): void {
    if (!this.glitchCtx || !this.glitchCanvas) return;

    const ctx = this.glitchCtx;
    const w = this.glitchCanvas.width;
    const h = this.glitchCanvas.height;

    ctx.clearRect(0, 0, w, h);

    // Horizontal scanline tears
    const numTears = Math.floor(5 + intensity * 15 * (1 - progress));
    for (let i = 0; i < numTears; i++) {
      const y = Math.random() * h;
      const height = 2 + Math.random() * 8 * intensity;
      const offset = (Math.random() - 0.5) * 100 * intensity * (1 - progress);

      ctx.drawImage(this.glitchCanvas, 0, y, w, height, offset, y, w, height);
    }

    // RGB channel separation
    if (intensity > 0.3) {
      ctx.globalCompositeOperation = 'screen';
      const shift = 5 * intensity * (1 - progress);

      // Red channel
      ctx.fillStyle = `rgba(255,0,0,${0.1 * intensity})`;
      ctx.fillRect(shift, 0, w, h);

      // Blue channel
      ctx.fillStyle = `rgba(0,0,255,${0.1 * intensity})`;
      ctx.fillRect(-shift, 0, w, h);

      ctx.globalCompositeOperation = 'source-over';
    }

    // Random noise blocks
    if (intensity > 0.5) {
      const blocks = Math.floor(10 * intensity);
      for (let i = 0; i < blocks; i++) {
        const x = Math.random() * w;
        const y = Math.random() * h;
        const bw = 20 + Math.random() * 100;
        const bh = 10 + Math.random() * 50;
        ctx.fillStyle = `rgba(${Math.random()*255},${Math.random()*255},${Math.random()*255},${0.3*intensity})`;
        ctx.fillRect(x, y, bw, bh);
      }
    }
  }

  private executeFakeCrash(config: JumpscareConfig): () => void {
    this.onFakeCrash(true);

    // Create fake BSOD / crash screen
    const crashScreen = document.createElement('div');
    crashScreen.style.cssText = `
      position: fixed; top: 0; left: 0; width: 100%; height: 100%;
      background: #0000aa; color: white; font-family: 'Consolas', monospace;
      font-size: 16px; line-height: 1.5; padding: 40px; z-index: 20000;
      opacity: 0; transition: opacity 100ms ease-in;
      overflow: hidden;
    `;
    crashScreen.innerHTML = `
      <pre style="margin:0; white-space: pre-wrap;">
A problem has been detected and Windows has been shut down to prevent damage
to your computer.

THE_ENTITY_DETECTED_IN_MEMORY

If this is the first time you've seen this error screen,
restart your computer. If this screen appears again, follow
these steps:

Check to make sure any new hardware or software is properly installed.
If this is a new installation, ask your hardware or software manufacturer
for any Windows updates you might need.

If problems continue, disable or remove any newly installed hardware
or software. Disable BIOS memory options such as caching or shadowing.
If you need to use Safe Mode to remove or disable components, restart
your computer, press F8 to select Advanced Startup Options, and then
select Safe Mode.

Technical information:

*** STOP: 0x0000007E (0xFFFFFFFFC0000005, 0xFFFFF80002A9B123,
                0xFFFFF80002A9A8F0, 0xFFFFF80002A9A148)

*** ENTITY.SYS - Address 0xFFFFF80002A9B123 base at 0xFFFFF80002A80000
      DateStamp 0x00000000

Beginning dump of physical memory
Physical memory dump complete.
Contact your system administrator or technical support group for further assistance.
      </pre>
    `;
    document.body.appendChild(crashScreen);

    requestAnimationFrame(() => {
      crashScreen.style.opacity = '1';
    });

    // Fake mouse cursor that moves erratically
    const fakeCursor = document.createElement('div');
    fakeCursor.style.cssText = `
      position: fixed; width: 16px; height: 16px;
      background: url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0 L16 8 L8 8 L8 16 L0 0" fill="white"/><path d="M0 0 L16 8 L8 8 L8 16 L0 0" stroke="black" stroke-width="1" fill="none"/></svg>') center/contain;
      pointer-events: none; z-index: 20001; transition: transform 50ms linear;
    `;
    document.body.appendChild(fakeCursor);

    let cursorX = window.innerWidth / 2;
    let cursorY = window.innerHeight / 2;
    const cursorInterval = setInterval(() => {
      cursorX += (Math.random() - 0.5) * 100;
      cursorY += (Math.random() - 0.5) * 100;
      cursorX = Math.max(0, Math.min(window.innerWidth - 16, cursorX));
      cursorY = Math.max(0, Math.min(window.innerHeight - 16, cursorY));
      fakeCursor.style.transform = `translate(${cursorX}px, ${cursorY}px)`;
    }, 50);

    return () => {
      clearInterval(cursorInterval);
      crashScreen.style.transition = 'opacity 200ms ease-out';
      crashScreen.style.opacity = '0';
      fakeCursor.remove();
      this.onFakeCrash(false);
      setTimeout(() => crashScreen.remove(), 200);
    };
  }

  private executeAudioCut(config: JumpscareConfig): () => void {
    this.onAudioCut(true);

    // Mute master gain
    const prevGain = this.masterGain.gain.value;
    this.masterGain.gain.value = 0;

    return () => {
      this.masterGain.gain.value = prevGain;
      this.onAudioCut(false);
    };
  }

  private executeScreenShake(config: JumpscareConfig): () => void {
    const magnitude = config.shakeMagnitude;
    const duration = config.duration;
    const startTime = performance.now();

    const animate = () => {
      const elapsed = performance.now() - startTime;
      const progress = elapsed / duration;

      if (progress >= 1) {
        this.screenshakeOffset = { x: 0, y: 0 };
        this.screenshakeDecay = 0;
        this.onScreenshake(0, 0);
        return;
      }

      const currentMag = magnitude * (1 - progress) * (0.5 + Math.random() * 0.5);
      this.screenshakeOffset.x = (Math.random() - 0.5) * currentMag * 2;
      this.screenshakeOffset.y = (Math.random() - 0.5) * currentMag * 2;
      this.onScreenshake(this.screenshakeOffset.x, this.screenshakeOffset.y);

      requestAnimationFrame(animate);
    };

    animate();

    return () => {
      this.screenshakeOffset = { x: 0, y: 0 };
      this.onScreenshake(0, 0);
    };
  }

  private executeChromaticAberration(config: JumpscareConfig): () => void {
    const amount = config.chromaticAberration;
    const duration = config.duration;
    const startTime = performance.now();

    const animate = () => {
      const elapsed = performance.now() - startTime;
      const progress = elapsed / duration;

      if (progress >= 1) {
        this.chromaticAberrationAmount = 0;
        this.onChromaticAberration(0);
        return;
      }

      this.chromaticAberrationAmount = amount * (1 - progress);
      this.onChromaticAberration(this.chromaticAberrationAmount);
      requestAnimationFrame(animate);
    };

    animate();

    return () => {
      this.chromaticAberrationAmount = 0;
      this.onChromaticAberration(0);
    };
  }

  private executeNoise(config: JumpscareConfig): () => void {
    const amount = config.noiseAmount;
    const duration = config.duration;
    const startTime = performance.now();

    const animate = () => {
      const elapsed = performance.now() - startTime;
      const progress = elapsed / duration;

      if (progress >= 1) {
        this.noiseAmount = 0;
        this.onNoise(0);
        return;
      }

      this.noiseAmount = amount * (1 - progress) * (0.7 + Math.random() * 0.3);
      this.onNoise(this.noiseAmount);
      requestAnimationFrame(animate);
    };

    animate();

    return () => {
      this.noiseAmount = 0;
      this.onNoise(0);
    };
  }

  private playAudio(bufferName: string, config: JumpscareConfig): () => void {
    const buffer = this.audioBuffers.get(bufferName);
    if (!buffer) return () => { };

    const source = this.audioContext.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = config.pitch;

    const gain = this.audioContext.createGain();
    gain.gain.value = config.volume;

    const filter = this.audioContext.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 4000;

    source.connect(filter);
    filter.connect(gain);
    gain.connect(this.masterGain);

    source.start(0);

    return () => {
      try { source.stop(); } catch { }
      source.disconnect();
      filter.disconnect();
      gain.disconnect();
    };
  }

  // State setters from HorrorDirector
  setMinigameActive(active: boolean): void {
    this.isMinigameActive = active;
  }

  setBlackoutActive(active: boolean): void {
    this.isBlackoutActive = active;
  }

  // Get current effect values for render loop
  getScreenshakeOffset(): { x: number; y: number } {
    return { ...this.screenshakeOffset };
  }

  getChromaticAberration(): number {
    return this.chromaticAberrationAmount;
  }

  getNoiseAmount(): number {
    return this.noiseAmount;
  }

  // Trigger random jumpscare (weighted by intensity)
  async triggerRandom(intensity: number): Promise<JumpscareInstance | null> {
    const types: JumpscareType[] = [
      'visual_flash', 'audio_scream', 'ui_corruption',
      'fullscreen_entity', 'mic_feedback', 'desktop_glitch',
      'fake_crash', 'audio_cut',
    ];

    // Weight towards more intense types at higher intensity
    let weights = types.map((_, i) => i + 1);
    if (intensity > 0.7) {
      weights = [1, 2, 3, 5, 6, 7, 8, 9]; // favor intense
    }

    const totalWeight = weights.reduce((a, b) => a + b, 0);
    let rand = Math.random() * totalWeight;
    for (let i = 0; i < types.length; i++) {
      rand -= weights[i];
      if (rand <= 0) {
        return this.trigger(types[i], intensity);
      }
    }

    return this.trigger(types[types.length - 1], intensity);
  }

  dispose(): void {
    this.pool.releaseAll();
    this.masterGain.disconnect();
    this.audioBuffers.clear();
    if (this.glitchCanvas && this.glitchCanvas.parentNode) {
      this.glitchCanvas.parentNode.removeChild(this.glitchCanvas);
    }
  }
}