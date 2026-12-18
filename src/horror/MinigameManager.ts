import { Pool } from '@core/Pool';

export type MinigameType = 'dial_alignment' | 'morse_relay' | 'demagnetization' | 'buffer_purge';

export type MinigameState = 'idle' | 'active' | 'success' | 'failure' | 'completed';

export interface MinigameConfig {
  type: MinigameType;
  difficulty: number;        // 0-1
  timeLimit: number;         // ms
  threatReduction: number;   // how much threat decreases on success
  threatIncrease: number;    // how much threat increases on failure
}

export interface MinigameInstance {
  id: string;
  config: MinigameConfig;
  state: MinigameState;
  startTime: number;
  endTime: number | null;
  progress: number;          // 0-1
  data: Record<string, unknown>;
  cleanup: () => void;
}

const MINIGAME_CONFIGS: Record<MinigameType, Omit<MinigameConfig, 'difficulty'>> = {
  dial_alignment: {
    type: 'dial_alignment',
    timeLimit: 15000,
    threatReduction: 0.25,
    threatIncrease: 0.15,
  },
  morse_relay: {
    type: 'morse_relay',
    timeLimit: 20000,
    threatReduction: 0.3,
    threatIncrease: 0.2,
  },
  demagnetization: {
    type: 'demagnetization',
    timeLimit: 12000,
    threatReduction: 0.2,
    threatIncrease: 0.1,
  },
  buffer_purge: {
    type: 'buffer_purge',
    timeLimit: 10000,
    threatReduction: 0.15,
    threatIncrease: 0.25,
  },
};

// Morse code dictionary
const MORSE_CODE: Record<string, string> = {
  'A': '.-', 'B': '-...', 'C': '-.-.', 'D': '-..', 'E': '.', 'F': '..-.',
  'G': '--.', 'H': '....', 'I': '..', 'J': '.---', 'K': '-.-', 'L': '.-..',
  'M': '--', 'N': '-.', 'O': '---', 'P': '.--.', 'Q': '--.-', 'R': '.-.',
  'S': '...', 'T': '-', 'U': '..-', 'V': '...-', 'W': '.--', 'X': '-..-',
  'Y': '-.--', 'Z': '--..', '0': '-----', '1': '.----', '2': '..---',
  '3': '...--', '4': '....-', '5': '.....', '6': '-....', '7': '--...',
  '8': '---..', '9': '----.', '.': '.-.-.-', ',': '--..--', '?': '..--..',
  '/': '-..-.', '@': '.--.-.', ' ': '/'
};

const MORSE_REVERSE: Record<string, string> = {};
for (const [char, code] of Object.entries(MORSE_CODE)) {
  MORSE_REVERSE[code] = char;
}

// Minigame words/phrases for morse relay
const MORSE_PHRASES = [
  'HELP', 'RUN', 'HIDE', 'LISTEN', 'WAIT', 'WATCH', 'SILENCE', 'DARKNESS',
  'ENTITY', 'SIGNAL', 'FREQUENCY', 'STATIC', 'VOICE', 'MIMIC', 'TRANSMISSION',
  'ALIVE', 'DEAD', 'FOUND', 'LOST', 'SAFE', 'DANGER'
];

// Dial alignment frequencies
const DIAL_FREQUENCIES = [
  { label: '87.5', freq: 87.5, bandwidth: 0.2 },
  { label: '88.1', freq: 88.1, bandwidth: 0.2 },
  { label: '89.3', freq: 89.3, bandwidth: 0.2 },
  { label: '90.7', freq: 90.7, bandwidth: 0.2 },
  { label: '91.5', freq: 91.5, bandwidth: 0.2 },
  { label: '92.9', freq: 92.9, bandwidth: 0.2 },
  { label: '94.1', freq: 94.1, bandwidth: 0.2 },
  { label: '95.5', freq: 95.5, bandwidth: 0.2 },
  { label: '96.9', freq: 96.9, bandwidth: 0.2 },
  { label: '98.3', freq: 98.3, bandwidth: 0.2 },
  { label: '99.7', freq: 99.7, bandwidth: 0.2 },
  { label: '101.1', freq: 101.1, bandwidth: 0.2 },
  { label: '102.5', freq: 102.5, bandwidth: 0.2 },
  { label: '103.9', freq: 103.9, bandwidth: 0.2 },
  { label: '105.3', freq: 105.3, bandwidth: 0.2 },
  { label: '107.9', freq: 107.9, bandwidth: 0.2 },
];

interface PooledMinigame {
  element: HTMLElement | null;
  animationFrame: number | null;
  startTime: number;
  config: MinigameConfig | null;
  onComplete: ((success: boolean) => void) | null;
  // Dial alignment
  targetFreq: number;
  currentFreq: number;
  dialRotation: number;
  // Morse relay
  targetPhrase: string;
  morseSequence: string;
  userInput: string;
  inputBuffer: string;
  lastInputTime: number;
  // Demagnetization
  magnetismLevel: number;
  demagDirection: number; // -1 or 1
  demagSpeed: number;
  // Buffer purge
  bufferCorruption: number;
  purgeProgress: number;
  purgeChunks: Array<{ x: number; y: number; w: number; h: number; corrupted: boolean }>;
}

export class MinigameManager {
  private readonly pool: Pool<PooledMinigame>;
  private activeMinigame: MinigameInstance | null = null;
  private onMinigameComplete: ((success: boolean, threatDelta: number) => void) | null = null;
  private onMinigameUpdate: ((instance: MinigameInstance) => void) | null = null;
  private audioContext: AudioContext | null = null;
  private dialOscillator: OscillatorNode | null = null;
  private dialGain: GainNode | null = null;
  private morseOscillator: OscillatorNode | null = null;
  private morseGain: GainNode | null = null;
  private staticNoise: AudioBufferSourceNode | null = null;
  private staticGain: GainNode | null = null;

  // Callbacks for rendering
  onRenderDialAlignment: (data: DialAlignmentRenderData) => void = () => { };
  onRenderMorseRelay: (data: MorseRelayRenderData) => void = () => { };
  onRenderDemagnetization: (data: DemagnetizationRenderData) => void = () => { };
  onRenderBufferPurge: (data: BufferPurgeRenderData) => void = () => { };

  constructor() {
    this.pool = new Pool<PooledMinigame>(
      () => ({
        element: null,
        animationFrame: null,
        startTime: 0,
        config: null,
        onComplete: null,
        targetFreq: 0,
        currentFreq: 0,
        dialRotation: 0,
        targetPhrase: '',
        morseSequence: '',
        userInput: '',
        inputBuffer: '',
        lastInputTime: 0,
        magnetismLevel: 1,
        demagDirection: 1,
        demagSpeed: 0,
        bufferCorruption: 1,
        purgeProgress: 0,
        purgeChunks: [],
      }),
      (item) => this.resetPooledItem(item),
      2,
      4
    );
  }

  setAudioContext(ctx: AudioContext): void {
    this.audioContext = ctx;
  }

  setCallbacks(
    onComplete: (success: boolean, threatDelta: number) => void,
    onUpdate: (instance: MinigameInstance) => void
  ): void {
    this.onMinigameComplete = onComplete;
    this.onMinigameUpdate = onUpdate;
  }

  private resetPooledItem(item: PooledMinigame): void {
    if (item.animationFrame) {
      cancelAnimationFrame(item.animationFrame);
      item.animationFrame = null;
    }
    if (item.element && item.element.parentNode) {
      item.element.parentNode.removeChild(item.element);
      item.element = null;
    }
    this.stopAllAudio();
    item.config = null;
    item.onComplete = null;
  }

  private stopAllAudio(): void {
    if (this.dialOscillator) {
      try { this.dialOscillator.stop(); } catch { }
      this.dialOscillator.disconnect();
      this.dialOscillator = null;
    }
    if (this.dialGain) {
      this.dialGain.disconnect();
      this.dialGain = null;
    }
    if (this.morseOscillator) {
      try { this.morseOscillator.stop(); } catch { }
      this.morseOscillator.disconnect();
      this.morseOscillator = null;
    }
    if (this.morseGain) {
      this.morseGain.disconnect();
      this.morseGain = null;
    }
    if (this.staticNoise) {
      try { this.staticNoise.stop(); } catch { }
      this.staticNoise.disconnect();
      this.staticNoise = null;
    }
    if (this.staticGain) {
      this.staticGain.disconnect();
      this.staticGain = null;
    }
  }

  async startMinigame(type: MinigameType, difficulty: number): Promise<MinigameInstance | null> {
    if (this.activeMinigame) return null;

    const baseConfig = MINIGAME_CONFIGS[type];
    const config: MinigameConfig = {
      ...baseConfig,
      difficulty: Math.max(0, Math.min(1, difficulty)),
    };

    const pooled = this.pool.acquire();
    pooled.config = config;
    pooled.startTime = performance.now();

    // Initialize type-specific data
    switch (type) {
      case 'dial_alignment':
        this.initDialAlignment(pooled, config);
        break;
      case 'morse_relay':
        this.initMorseRelay(pooled, config);
        break;
      case 'demagnetization':
        this.initDemagnetization(pooled, config);
        break;
      case 'buffer_purge':
        this.initBufferPurge(pooled, config);
        break;
    }

    // Create UI overlay
    pooled.element = this.createMinigameOverlay(type, config);

    const instance: MinigameInstance = {
      id: `minigame_${type}_${pooled.startTime}`,
      config,
      state: 'active',
      startTime: pooled.startTime,
      endTime: null,
      progress: 0,
      data: {},
      cleanup: () => this.cleanupMinigame(instance, pooled, false),
    };

    this.activeMinigame = instance;
    this.runMinigameLoop(pooled, instance);

    return instance;
  }

  private initDialAlignment(pooled: PooledMinigame, config: MinigameConfig): void {
    // Pick random target frequency
    const freqIndex = Math.floor(Math.random() * DIAL_FREQUENCIES.length);
    pooled.targetFreq = DIAL_FREQUENCIES[freqIndex].freq;
    pooled.currentFreq = 87.5 + Math.random() * 20; // Random start
    pooled.dialRotation = (pooled.currentFreq - 87.5) / 20 * Math.PI * 2;

    // Start dial audio
    this.startDialAudio(pooled);
  }

  private startDialAudio(pooled: PooledMinigame): void {
    if (!this.audioContext) return;

    this.dialGain = this.audioContext.createGain();
    this.dialGain.gain.value = 0.1;
    this.dialGain.connect(this.audioContext.destination);

    this.dialOscillator = this.audioContext.createOscillator();
    this.dialOscillator.type = 'sine';
    this.dialOscillator.frequency.value = pooled.currentFreq * 1e6; // Convert MHz to Hz (scaled)
    this.dialOscillator.connect(this.dialGain);
    this.dialOscillator.start();

    // Static noise when off-frequency
    this.staticGain = this.audioContext.createGain();
    this.staticGain.gain.value = 0.05;
    this.staticGain.connect(this.audioContext.destination);

    // Generate static buffer
    const buffer = this.generateStaticBuffer(2.0);
    this.staticNoise = this.audioContext.createBufferSource();
    this.staticNoise.buffer = buffer;
    this.staticNoise.loop = true;
    this.staticNoise.connect(this.staticGain);
    this.staticNoise.start();
  }

  private generateStaticBuffer(duration: number): AudioBuffer {
    const sampleRate = this.audioContext!.sampleRate;
    const buffer = this.audioContext!.createBuffer(1, sampleRate * duration, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      data[i] = (Math.random() * 2 - 1) * 0.3;
    }
    return buffer;
  }

  private initMorseRelay(pooled: PooledMinigame, config: MinigameConfig): void {
    // Select phrase based on difficulty
    const phrasePool = MORSE_PHRASES.filter(p => p.length <= 5 + Math.floor(config.difficulty * 10));
    pooled.targetPhrase = phrasePool[Math.floor(Math.random() * phrasePool.length)];

    // Convert to morse
    pooled.morseSequence = pooled.targetPhrase
      .split('')
      .map(c => MORSE_CODE[c.toUpperCase()] || '')
      .join(' ');

    pooled.userInput = '';
    pooled.inputBuffer = '';
    pooled.lastInputTime = 0;

    // Start morse audio
    this.startMorseAudio();
  }

  private startMorseAudio(): void {
    if (!this.audioContext) return;

    this.morseGain = this.audioContext.createGain();
    this.morseGain.gain.value = 0.15;
    this.morseGain.connect(this.audioContext.destination);

    this.morseOscillator = this.audioContext.createOscillator();
    this.morseOscillator.type = 'square';
    this.morseOscillator.frequency.value = 800;
    this.morseOscillator.connect(this.morseGain);
    this.morseOscillator.start();

    // Initially muted
    this.morseGain.gain.value = 0;
  }

  private initDemagnetization(pooled: PooledMinigame, config: MinigameConfig): void {
    pooled.magnetismLevel = 1.0;
    pooled.demagDirection = Math.random() > 0.5 ? 1 : -1;
    pooled.demagSpeed = 0;
  }

  private initBufferPurge(pooled: PooledMinigame, config: MinigameConfig): void {
    pooled.bufferCorruption = 0.5 + config.difficulty * 0.5;
    pooled.purgeProgress = 0;

    // Create grid of buffer chunks
    const cols = 8;
    const rows = 6;
    pooled.purgeChunks = [];
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        pooled.purgeChunks.push({
          x: x / cols,
          y: y / rows,
          w: 1 / cols,
          h: 1 / rows,
          corrupted: Math.random() < pooled.bufferCorruption,
        });
      }
    }
  }

  private createMinigameOverlay(type: MinigameType, config: MinigameConfig): HTMLElement {
    const overlay = document.createElement('div');
    overlay.id = `minigame-overlay-${type}`;
    overlay.style.cssText = `
      position: fixed; top: 0; left: 0; width: 100%; height: 100%;
      background: rgba(0, 0, 0, 0.95); z-index: 5000;
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      font-family: 'Courier New', monospace; color: #0f0;
      pointer-events: auto;
    `;

    // Timer bar
    const timerContainer = document.createElement('div');
    timerContainer.style.cssText = `
      width: 80%; max-width: 600px; height: 8px;
      background: #111; border: 2px solid #0f0; border-radius: 4px;
      margin-bottom: 20px; overflow: hidden; position: relative;
    `;
    const timerBar = document.createElement('div');
    timerBar.id = 'minigame-timer-bar';
    timerBar.style.cssText = `
      width: 100%; height: 100%; background: linear-gradient(90deg, #0f0, #ff0, #f00);
      transform-origin: left; transition: width 100ms linear, background 100ms;
    `;
    timerContainer.appendChild(timerBar);
    overlay.appendChild(timerContainer);

    // Minigame-specific content
    const content = document.createElement('div');
    content.id = 'minigame-content';
    content.style.cssText = 'flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;';
    overlay.appendChild(content);

    // Instructions
    const instructions = document.createElement('div');
    instructions.id = 'minigame-instructions';
    instructions.style.cssText = 'margin-bottom: 20px; text-align: center; color: #8f8; font-size: 14px;';
    overlay.appendChild(instructions);

    this.updateInstructions(type, instructions, config);

    document.body.appendChild(overlay);
    return overlay;
  }

  private updateInstructions(type: MinigameType, element: HTMLElement, config: MinigameConfig): void {
    switch (type) {
      case 'dial_alignment':
        element.innerHTML = `
          <div>TUNE THE DIAL TO FIND THE SIGNAL</div>
          <div style="font-size: 12px; color: #888; margin-top: 8px;">
            Use LEFT/RIGHT arrows or A/D to rotate. Signal gets clearer when aligned.
          </div>
        `;
        break;
      case 'morse_relay':
        element.innerHTML = `
          <div>DECODE AND TRANSMIT THE MESSAGE</div>
          <div style="font-size: 12px; color: #888; margin-top: 8px;">
            Press SPACE for DOT (.), hold for DASH (-). Release to confirm letter.
          </div>
        `;
        break;
      case 'demagnetization':
        element.innerHTML = `
          <div>DEMAGNETIZE THE TAPE HEADS</div>
          <div style="font-size: 12px; color: #888; margin-top: 8px;">
            Move mouse LEFT/RIGHT to find the null point. Magnetism drops at center.
          </div>
        `;
        break;
      case 'buffer_purge':
        element.innerHTML = `
          <div>PURGE CORRUPTED BUFFER SECTORS</div>
          <div style="font-size: 12px; color: #888; margin-top: 8px;">
            Click corrupted (red) sectors to purge. Clear all before time runs out.
          </div>
        `;
        break;
    }
  }

  private runMinigameLoop(pooled: PooledMinigame, instance: MinigameInstance): void {
    const loop = () => {
      if (!this.activeMinigame || this.activeMinigame.id !== instance.id) return;

      const now = performance.now();
      const elapsed = now - pooled.startTime;
      const progress = Math.min(1, elapsed / instance.config.timeLimit);

      instance.progress = progress;
      instance.endTime = now;

      // Update timer bar
      const timerBar = document.getElementById('minigame-timer-bar');
      if (timerBar) {
        timerBar.style.width = `${(1 - progress) * 100}%`;
        if (progress > 0.7) timerBar.style.background = 'linear-gradient(90deg, #ff0, #f00, #f00)';
        if (progress > 0.9) timerBar.style.background = '#f00';
      }

      // Type-specific update
      let success = false;
      let failed = false;

      switch (instance.config.type) {
        case 'dial_alignment':
          success = this.updateDialAlignment(pooled, instance, progress);
          break;
        case 'morse_relay':
          success = this.updateMorseRelay(pooled, instance, progress);
          break;
        case 'demagnetization':
          success = this.updateDemagnetization(pooled, instance, progress);
          break;
        case 'buffer_purge':
          success = this.updateBufferPurge(pooled, instance, progress);
          break;
      }

      failed = progress >= 1 && !success;

      // Render
      this.renderMinigame(pooled, instance);

      if (success) {
        this.completeMinigame(instance, pooled, true);
        return;
      }
      if (failed) {
        this.completeMinigame(instance, pooled, false);
        return;
      }

      pooled.animationFrame = requestAnimationFrame(loop);
    };

    pooled.animationFrame = requestAnimationFrame(loop);
  }

  // Dial Alignment: tune frequency to match target
  private updateDialAlignment(pooled: PooledMinigame, instance: MinigameInstance, progress: number): boolean {
    const diff = Math.abs(pooled.currentFreq - pooled.targetFreq);
    const threshold = 0.05 * (1 + instance.config.difficulty); // tighter at higher difficulty

    instance.data = {
      currentFreq: pooled.currentFreq.toFixed(1),
      targetFreq: pooled.targetFreq.toFixed(1),
      signalStrength: Math.max(0, 1 - diff / 0.5),
      aligned: diff < threshold,
    };

    // Update audio
    if (this.dialOscillator) {
      this.dialOscillator.frequency.value = pooled.currentFreq * 1e6;
    }
    if (this.staticGain) {
      const signalStrength = instance.data.signalStrength as number;
      this.staticGain.gain.value = 0.1 * (1 - signalStrength) * (0.5 + instance.config.difficulty * 0.5);
    }

    // Check for alignment held for 1 second
    if (diff < threshold) {
      if (!instance.data.alignStartTime) {
        instance.data.alignStartTime = performance.now();
      } else if (performance.now() - (instance.data.alignStartTime as number) > 1000) {
        return true;
      }
    } else {
      instance.data.alignStartTime = null;
    }

    return false;
  }

  // Morse Relay: decode incoming, transmit outgoing
  private updateMorseRelay(pooled: PooledMinigame, instance: MinigameInstance, progress: number): boolean {
    // Auto-play the target morse sequence periodically
    if (!instance.data.nextPlayTime || performance.now() > instance.data.nextPlayTime) {
      this.playMorseSequence(pooled.morseSequence);
      instance.data.nextPlayTime = performance.now() + 8000 + Math.random() * 5000;
    }

    instance.data = {
      targetPhrase: pooled.targetPhrase,
      morseSequence: pooled.morseSequence,
      userInput: pooled.userInput,
      decodedSoFar: this.decodeMorse(pooled.userInput),
      timeRemaining: instance.config.timeLimit - (performance.now() - pooled.startTime),
    };

    return pooled.userInput.toUpperCase() === pooled.targetPhrase;
  }

  private playMorseSequence(sequence: string): void {
    if (!this.morseGain || !this.audioContext) return;

    let time = this.audioContext.currentTime;
    const unit = 0.1; // 100ms per unit

    for (const char of sequence) {
      if (char === '.') {
        this.morseGain.gain.setValueAtTime(0.15, time);
        this.morseGain.gain.setValueAtTime(0, time + unit);
        time += unit * 2; // dot + gap
      } else if (char === '-') {
        this.morseGain.gain.setValueAtTime(0.15, time);
        this.morseGain.gain.setValueAtTime(0, time + unit * 3);
        time += unit * 4; // dash + gap
      } else if (char === ' ') {
        time += unit * 3; // letter gap
      } else if (char === '/') {
        time += unit * 7; // word gap
      }
    }
  }

  private decodeMorse(input: string): string {
    const parts = input.trim().split(' ');
    let result = '';
    for (const part of parts) {
      if (part in MORSE_REVERSE) {
        result += MORSE_REVERSE[part];
      } else if (part === '') {
        result += ' ';
      } else {
        result += '?';
      }
    }
    return result;
  }

  // Demagnetization: find null point by moving mouse
  private updateDemagnetization(pooled: PooledMinigame, instance: MinigameInstance, progress: number): boolean {
    // Magnetism decreases near center (0), increases at edges
    const centerOffset = Math.abs(pooled.demagDirection * pooled.magnetismLevel - 0.5) * 2;
    pooled.magnetismLevel = Math.max(0, pooled.magnetismLevel - 0.001 * (1 - centerOffset));

    // Apply player input (demagSpeed from mouse movement)
    pooled.magnetismLevel = Math.max(0, pooled.magnetismLevel - Math.abs(pooled.demagSpeed) * 0.01);
    pooled.demagSpeed *= 0.95; // decay

    instance.data = {
      magnetismLevel: pooled.magnetismLevel,
      targetZone: 0.5,
      currentPosition: pooled.demagDirection * pooled.magnetismLevel,
      demagSpeed: pooled.demagSpeed,
    };

    return pooled.magnetismLevel < 0.05;
  }

  // Buffer Purge: click corrupted sectors
  private updateBufferPurge(pooled: PooledMinigame, instance: MinigameInstance, progress: number): boolean {
    // Corruption spreads over time
    if (Math.random() < 0.001 * (1 + instance.config.difficulty * 2)) {
      const cleanChunks = pooled.purgeChunks.filter(c => !c.corrupted);
      if (cleanChunks.length > 0) {
        const victim = cleanChunks[Math.floor(Math.random() * cleanChunks.length)];
        victim.corrupted = true;
      }
    }

    const corruptedCount = pooled.purgeChunks.filter(c => c.corrupted).length;
    const totalCount = pooled.purgeChunks.length;
    pooled.purgeProgress = 1 - corruptedCount / totalCount;

    instance.data = {
      purgeProgress: pooled.purgeProgress,
      corruptedCount,
      totalCount,
      chunks: pooled.purgeChunks,
    };

    return corruptedCount === 0;
  }

  private renderMinigame(pooled: PooledMinigame, instance: MinigameInstance): void {
    const content = document.getElementById('minigame-content');
    if (!content) return;

    switch (instance.config.type) {
      case 'dial_alignment':
        this.renderDialAlignment(content, pooled, instance);
        break;
      case 'morse_relay':
        this.renderMorseRelay(content, pooled, instance);
        break;
      case 'demagnetization':
        this.renderDemagnetization(content, pooled, instance);
        break;
      case 'buffer_purge':
        this.renderBufferPurge(content, pooled, instance);
        break;
    }

    // Call render callbacks
    this.callRenderCallbacks(pooled, instance);
  }

  private renderDialAlignment(content: HTMLElement, pooled: PooledMinigame, instance: MinigameInstance): void {
    const diff = Math.abs(pooled.currentFreq - pooled.targetFreq);
    const signalStrength = Math.max(0, 1 - diff / 0.5);
    const aligned = diff < 0.05 * (1 + instance.config.difficulty);

    content.innerHTML = `
      <div style="text-align: center;">
        <div style="font-size: 48px; font-weight: bold; margin-bottom: 20px; color: ${aligned ? '#0f0' : '#f00'};">
          ${pooled.currentFreq.toFixed(1)} MHz
        </div>
        <div style="font-size: 18px; color: #888; margin-bottom: 30px;">
          TARGET: ${pooled.targetFreq.toFixed(1)} MHz
        </div>
        <div style="width: 400px; height: 60px; background: #111; border: 2px solid #333; border-radius: 4px; position: relative; margin: 0 auto;">
          <!-- Frequency markers -->
          ${DIAL_FREQUENCIES.map(f => `
            <div style="position: absolute; top: -20px; left: ${(f.freq - 87.5) / 20 * 100}%; transform: translateX(-50%); color: #666; font-size: 10px;">
              ${f.label}
            </div>
          `).join('')}
          <!-- Signal strength bar -->
          <div style="position: absolute; top: 10px; left: 10px; right: 10px; bottom: 10px; background: linear-gradient(90deg, #f00, #ff0, #0f0); opacity: ${0.3 + signalStrength * 0.7}; border-radius: 2px;"></div>
          <!-- Current position needle -->
          <div style="position: absolute; top: 0; bottom: 0; left: ${(pooled.currentFreq - 87.5) / 20 * 100}%; width: 3px; background: #fff; transform: translateX(-50%); box-shadow: 0 0 10px #fff;"></div>
          <!-- Target zone -->
          <div style="position: absolute; top: 0; bottom: 0; left: ${(pooled.targetFreq - 0.1 - 87.5) / 20 * 100}%; width: ${0.2 / 20 * 100}%; background: rgba(0,255,0,0.3); border: 1px dashed #0f0;"></div>
        </div>
        <div style="margin-top: 20px; font-size: 14px;">
          Signal: <span style="color: ${signalStrength > 0.7 ? '#0f0' : signalStrength > 0.3 ? '#ff0' : '#f00'}">${Math.round(signalStrength * 100)}%</span>
          ${aligned ? ' <span style="color: #0f0; animation: blink 1s infinite;">● LOCKED</span>' : ''}
        </div>
      </div>
    `;
  }

  private renderMorseRelay(content: HTMLElement, pooled: PooledMinigame, instance: MinigameInstance): void {
    content.innerHTML = `
      <div style="text-align: center; max-width: 800px;">
        <div style="font-size: 14px; color: #888; margin-bottom: 10px;">INCOMING TRANSMISSION:</div>
        <div style="font-family: monospace; font-size: 20px; letter-spacing: 2px; margin-bottom: 20px; color: #0f0; word-break: break-all;">
          ${pooled.morseSequence}
        </div>
        <div style="font-size: 14px; color: #888; margin-bottom: 10px;">YOUR INPUT:</div>
        <div style="font-family: monospace; font-size: 24px; letter-spacing: 4px; margin-bottom: 10px; color: #ff0; min-height: 36px;">
          ${pooled.userInput || '<span style="color: #444;">_</span>'}
        </div>
        <div style="font-size: 14px; color: #888; margin-bottom: 10px;">DECODED:</div>
        <div style="font-family: monospace; font-size: 28px; letter-spacing: 8px; margin-bottom: 20px; color: ${this.decodeMorse(pooled.userInput) === pooled.targetPhrase ? '#0f0' : '#ff0'};">
          ${this.decodeMorse(pooled.userInput) || '<span style="color: #444;">_</span>'}
        </div>
        <div style="font-size: 12px; color: #666;">
          Target: ${pooled.targetPhrase} | ${pooled.targetPhrase.length - pooled.userInput.replace(/[.\-]/g, '').length} chars remaining
        </div>
      </div>
    `;
  }

  private renderDemagnetization(content: HTMLElement, pooled: PooledMinigame, instance: MinigameInstance): void {
    const level = pooled.magnetismLevel;
    const success = level < 0.05;

    content.innerHTML = `
      <div style="text-align: center;">
        <div style="font-size: 24px; margin-bottom: 30px; color: ${success ? '#0f0' : level < 0.3 ? '#ff0' : '#f00'};">
          MAGNETISM: ${Math.round(level * 100)}%
        </div>
        <div style="width: 500px; height: 100px; background: #111; border: 2px solid #333; border-radius: 8px; position: relative; margin: 0 auto;">
          <!-- Magnetism level bar -->
          <div style="position: absolute; top: 20px; left: 20px; right: 20px; bottom: 20px; background: linear-gradient(90deg, #0f0, #ff0, #f00); width: ${level * 100}%; transition: width 100ms;"></div>
          <!-- Center marker -->
          <div style="position: absolute; top: 10px; bottom: 10px; left: 50%; width: 2px; background: #0f0; transform: translateX(-50%);"></div>
          <!-- Current position -->
          <div style="position: absolute; top: 10px; bottom: 10px; left: ${50 + (pooled.demagDirection * level - 0.5) * 100}%; width: 4px; background: #fff; transform: translateX(-50%); box-shadow: 0 0 15px #fff; transition: left 50ms;"></div>
          <!-- Null zone -->
          <div style="position: absolute; top: 10px; bottom: 10px; left: 45%; right: 45%; background: rgba(0,255,0,0.1); border: 1px dashed #0f0;"></div>
        </div>
        <div style="margin-top: 20px; font-size: 14px; color: #888;">
          Move mouse horizontally to find the null point (center)
        </div>
      </div>
    `;
  }

  private renderBufferPurge(content: HTMLElement, pooled: PooledMinigame, instance: MinigameInstance): void {
    const cols = 8;
    const rows = 6;
    const chunkSize = 60;

    content.innerHTML = `
      <div style="text-align: center;">
        <div style="font-size: 18px; margin-bottom: 20px;">
          PURGE PROGRESS: ${Math.round(pooled.purgeProgress * 100)}%
        </div>
        <div style="display: inline-grid; grid-template-columns: repeat(${cols}, ${chunkSize}px); gap: 4px; margin-bottom: 20px;">
          ${pooled.purgeChunks.map((chunk, i) => `
            <div class="buffer-chunk" data-index="${i}"
              style="width: ${chunkSize}px; height: ${chunkSize}px; background: ${chunk.corrupted ? '#f00' : '#0f0'};
                     border: 2px solid ${chunk.corrupted ? '#800' : '#080'}; border-radius: 4px;
                     cursor: ${chunk.corrupted ? 'pointer' : 'default'}; opacity: ${chunk.corrupted ? 1 : 0.5};
                     transition: all 100ms; display: flex; align-items: center; justify-content: center;
                     font-size: 10px; color: #000;">
              ${chunk.corrupted ? '█' : ''}
            </div>
          `).join('')}
        </div>
        <div style="font-size: 12px; color: #888;">
          Corrupted: ${pooled.purgeChunks.filter(c => c.corrupted).length} / ${pooled.purgeChunks.length}
        </div>
      </div>
    `;

    // Add click handlers
    content.querySelectorAll('.buffer-chunk').forEach(el => {
      el.addEventListener('click', (e) => {
        const index = parseInt((e.currentTarget as HTMLElement).dataset.index || '0');
        if (index < pooled.purgeChunks.length && pooled.purgeChunks[index].corrupted) {
          pooled.purgeChunks[index].corrupted = false;
          // Visual feedback
          (e.currentTarget as HTMLElement).style.background = '#0f0';
          (e.currentTarget as HTMLElement).style.borderColor = '#080';
          (e.currentTarget as HTMLElement).style.opacity = '0.5';
          (e.currentTarget as HTMLElement).style.cursor = 'default';
          (e.currentTarget as HTMLElement).textContent = '';
        }
      });
    });
  }

  private callRenderCallbacks(pooled: PooledMinigame, instance: MinigameInstance): void {
    switch (instance.config.type) {
      case 'dial_alignment':
        this.onRenderDialAlignment({
          currentFreq: pooled.currentFreq,
          targetFreq: pooled.targetFreq,
          signalStrength: instance.data.signalStrength as number,
          aligned: instance.data.aligned as boolean,
          progress: instance.progress,
        });
        break;
      case 'morse_relay':
        this.onRenderMorseRelay({
          targetPhrase: pooled.targetPhrase,
          morseSequence: pooled.morseSequence,
          userInput: pooled.userInput,
          decodedSoFar: instance.data.decodedSoFar as string,
          progress: instance.progress,
        });
        break;
      case 'demagnetization':
        this.onRenderDemagnetization({
          magnetismLevel: pooled.magnetismLevel,
          currentPosition: instance.data.currentPosition as number,
          progress: instance.progress,
        });
        break;
      case 'buffer_purge':
        this.onRenderBufferPurge({
          purgeProgress: pooled.purgeProgress,
          chunks: pooled.purgeChunks,
          progress: instance.progress,
        });
        break;
    }
  }

  // Input handlers
  handleKeyDown(event: KeyboardEvent): boolean {
    if (!this.activeMinigame) return false;

    const pooled = Array.from((this.pool as any)._available).find((p: PooledMinigame) => p.config === this.activeMinigame?.config);
    if (!pooled) return false;

    let handled = false;

    switch (this.activeMinigame.config.type) {
      case 'dial_alignment':
        if (event.key === 'ArrowLeft' || event.key === 'a' || event.key === 'A') {
          pooled.currentFreq = Math.max(87.5, pooled.currentFreq - 0.02 * (1 + pooled.config!.difficulty));
          pooled.dialRotation = (pooled.currentFreq - 87.5) / 20 * Math.PI * 2;
          handled = true;
        } else if (event.key === 'ArrowRight' || event.key === 'd' || event.key === 'D') {
          pooled.currentFreq = Math.min(107.9, pooled.currentFreq + 0.02 * (1 + pooled.config!.difficulty));
          pooled.dialRotation = (pooled.currentFreq - 87.5) / 20 * Math.PI * 2;
          handled = true;
        }
        break;

      case 'morse_relay':
        if (event.key === ' ' && event.repeat === false) {
          pooled.lastInputTime = performance.now();
          pooled.inputBuffer = '.';
          handled = true;
        }
        break;

      case 'demagnetization':
        // Handled by mouse move
        break;

      case 'buffer_purge':
        // Handled by click
        break;
    }

    return handled;
  }

  handleKeyUp(event: KeyboardEvent): boolean {
    if (!this.activeMinigame) return false;

    const pooled = Array.from((this.pool as any)._available).find((p: PooledMinigame) => p.config === this.activeMinigame?.config);
    if (!pooled) return false;

    let handled = false;

    switch (this.activeMinigame.config.type) {
      case 'morse_relay':
        if (event.key === ' ') {
          const holdDuration = performance.now() - pooled.lastInputTime;
          const symbol = holdDuration > 200 ? '-' : '.';
          pooled.userInput += symbol;
          pooled.inputBuffer = '';
          handled = true;
        } else if (event.key === 'Backspace') {
          pooled.userInput = pooled.userInput.slice(0, -1);
          handled = true;
        }
        break;
    }

    return handled;
  }

  handleMouseMove(event: MouseEvent): boolean {
    if (!this.activeMinigame || this.activeMinigame.config.type !== 'demagnetization') return false;

    const pooled = Array.from((this.pool as any)._available).find((p: PooledMinigame) => p.config === this.activeMinigame?.config);
    if (!pooled) return false;

    // Normalize mouse X to -1..1
    const normalizedX = (event.clientX / window.innerWidth) * 2 - 1;
    pooled.demagDirection = normalizedX > 0 ? 1 : -1;
    pooled.demagSpeed = normalizedX * 2;

    return true;
  }

  private completeMinigame(instance: MinigameInstance, pooled: PooledMinigame, success: boolean): void {
    instance.state = success ? 'success' : 'failure';
    instance.endTime = performance.now();
    instance.progress = 1;

    const threatDelta = success ? -instance.config.threatReduction : instance.config.threatIncrease;

    if (this.onMinigameComplete) {
      this.onMinigameComplete(success, threatDelta);
    }

    // Show result briefly
    this.showResult(success, instance.config.type);

    // Cleanup after delay
    setTimeout(() => {
      this.cleanupMinigame(instance, pooled, success);
    }, 1500);
  }

  private showResult(success: boolean, type: MinigameType): void {
    const content = document.getElementById('minigame-content');
    if (!content) return;

    content.innerHTML = `
      <div style="text-align: center; font-size: 48px; color: ${success ? '#0f0' : '#f00'};">
        ${success ? 'SUCCESS' : 'FAILURE'}
      </div>
      <div style="margin-top: 20px; font-size: 18px; color: #888;">
        ${success ? 'Signal stabilized. Threat reduced.' : 'Signal lost. Threat increased.'}
      </div>
    `;
  }

  private cleanupMinigame(instance: MinigameInstance, pooled: PooledMinigame, success: boolean): void {
    instance.state = 'completed';
    instance.cleanup = () => { };

    if (pooled.element && pooled.element.parentNode) {
      pooled.element.parentNode.removeChild(pooled.element);
    }

    this.stopAllAudio();
    this.pool.release(pooled);
    this.activeMinigame = null;
  }

  cancelCurrentMinigame(): void {
    if (this.activeMinigame) {
      const pooled = Array.from((this.pool as any)._available).find((p: PooledMinigame) => p.config === this.activeMinigame?.config);
      if (pooled) {
        this.cleanupMinigame(this.activeMinigame, pooled, false);
      }
    }
  }

  getActiveMinigame(): MinigameInstance | null {
    return this.activeMinigame;
  }

  isMinigameActive(): boolean {
    return this.activeMinigame !== null;
  }

  dispose(): void {
    this.cancelCurrentMinigame();
    this.pool.releaseAll();
    this.stopAllAudio();
  }
}

// Render data interfaces
export interface DialAlignmentRenderData {
  currentFreq: number;
  targetFreq: number;
  signalStrength: number;
  aligned: boolean;
  progress: number;
}

export interface MorseRelayRenderData {
  targetPhrase: string;
  morseSequence: string;
  userInput: string;
  decodedSoFar: string;
  progress: number;
}

export interface DemagnetizationRenderData {
  magnetismLevel: number;
  currentPosition: number;
  progress: number;
}

export interface BufferPurgeRenderData {
  purgeProgress: number;
  chunks: Array<{ x: number; y: number; w: number; h: number; corrupted: boolean }>;
  progress: number;
}