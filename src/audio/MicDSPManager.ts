import { Float32RingBuffer } from '@core/Pool';
import { globalScheduler } from '@core/Scheduler';

export interface AudioLevelData {
  rms: number;
  peak: number;
  gain: number;
  timestamp: number;
}

export interface CalibrationResult {
  noiseFloor: number;
  peak: number;
  recommendedThreshold: number;
}

export type MicState = 'idle' | 'requesting' | 'calibrating' | 'active' | 'error' | 'denied';

export interface MicDSPConfig {
  sampleRate: number;
  frameSize: number;
  ringBufferSeconds: number;
  calibrationSeconds: number;
  noiseFloorMultiplier: number;
  clipCeiling: number;
  gateThreshold: number;
  vadEnabled: boolean;
}

export const DEFAULT_MIC_CONFIG: MicDSPConfig = {
  sampleRate: 48000,
  frameSize: 128,
  ringBufferSeconds: 2.0,
  calibrationSeconds: 3.0,
  noiseFloorMultiplier: 1.5,
  clipCeiling: 0.95,
  gateThreshold: 0.001,
  vadEnabled: true,
};

export class MicDSPManager {
  private readonly config: MicDSPConfig;
  private audioContext: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private ringBuffer: Float32RingBuffer;
  private state: MicState = 'idle';
  private calibrationResolve: ((result: CalibrationResult) => void) | null = null;
  private calibrationReject: ((error: Error) => void) | null = null;
  private noiseFloor = 0.01;
  private adaptiveFloor = 0.01;
  private lastRMS = 0;
  private lastPeak = 0;
  private lastGain = 1;
  private levelCallbacks: Set<(data: AudioLevelData) => void> = new Set();
  private vadCallbacks: Set<(speaking: boolean) => void> = new Set();
  private stateCallbacks: Set<(state: MicState) => void> = new Set();
  private ringBufferUpdateId: number | null = null;
  private readonly ringBufferCapacity: number;

  constructor(config: Partial<MicDSPConfig> = {}) {
    this.config = { ...DEFAULT_MIC_CONFIG, ...config };
    this.ringBufferCapacity = Math.floor(this.config.sampleRate * this.config.ringBufferSeconds);
    this.ringBuffer = new Float32RingBuffer(this.ringBufferCapacity);
  }

  async initialize(): Promise<void> {
    if (this.state !== 'idle') return;

    this.setState('requesting');

    try {
      this.audioContext = new AudioContext({
        sampleRate: this.config.sampleRate,
        latencyHint: 'interactive',
      });

      // Resume if suspended (browser policy)
      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
      }

      // Load worklet
      await this.audioContext.audioWorklet.addModule('/src/workers/audio-worklet-processor.ts');

      // Request microphone
      this.mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          sampleRate: this.config.sampleRate,
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });

      this.sourceNode = this.audioContext.createMediaStreamSource(this.mediaStream);
      this.workletNode = new AudioWorkletNode(this.audioContext, 'audio-worklet-processor', {
        outputChannelCount: [1],
      });

      // Connect: mic -> worklet -> destination (silent, we don't want monitor feedback)
      this.sourceNode.connect(this.workletNode);
      this.workletNode.connect(this.audioContext.destination);

      // Worklet message handler
      this.workletNode.port.onmessage = this.handleWorkletMessage.bind(this);

      // Configure worklet
      this.workletNode.port.postMessage({
        type: 'config',
        payload: {
          noiseFloor: this.noiseFloor,
          clipCeiling: this.config.clipCeiling,
          gateThreshold: this.config.gateThreshold,
          gateEnabled: this.config.vadEnabled,
        },
      });

      // Start ring buffer polling
      this.startRingBufferPolling();

      this.setState('active');
    } catch (error) {
      this.cleanup();
      this.setState('error');
      throw error;
    }
  }

  async calibrate(): Promise<CalibrationResult> {
    if (this.state !== 'active' || !this.workletNode) {
      throw new Error('Mic not active');
    }

    this.setState('calibrating');

    return new Promise((resolve, reject) => {
      this.calibrationResolve = resolve;
      this.calibrationReject = reject;
      this.workletNode!.port.postMessage({ type: 'calibrate_start' });

      // Timeout after calibrationSeconds + 1s buffer
      globalScheduler.schedule(this.config.calibrationSeconds * 1000 + 1000, () => {
        if (this.calibrationResolve) {
          this.calibrationReject!(new Error('Calibration timeout'));
          this.calibrationResolve = null;
          this.calibrationReject = null;
          this.setState('active');
        }
      });
    });
  }

  private handleWorkletMessage(event: MessageEvent): void {
    const { type, payload } = event.data;

    switch (type) {
      case 'calibrated':
        this.noiseFloor = payload.noiseFloor;
        this.adaptiveFloor = payload.noiseFloor;
        this.calibrationResolve?.({
          noiseFloor: payload.noiseFloor,
          peak: payload.peak,
          recommendedThreshold: payload.noiseFloor * 3,
        });
        this.calibrationResolve = null;
        this.calibrationReject = null;
        this.setState('active');
        break;

      case 'audio_level':
        this.lastRMS = payload.rms;
        this.lastPeak = payload.peak;
        this.lastGain = payload.gain;
        this.updateAdaptiveFloor(payload.rms);
        this.notifyLevelCallbacks(payload);
        break;

      case 'vad_speech':
        this.notifyVADCallbacks(true);
        break;

      case 'ring_data':
        this.updateRingBuffer(payload);
        break;
    }
  }

  private updateAdaptiveFloor(rms: number): void {
    // Slow attack: adaptive floor follows sustained noise
    const target = rms * 2.0;
    this.adaptiveFloor += (target - this.adaptiveFloor) * 0.001;
    this.adaptiveFloor = Math.max(this.adaptiveFloor, this.noiseFloor);
  }

  private updateRingBuffer(data: { buffer: Float32Array; writeIndex: number; size: number }): void {
    // The worklet sends a copy of its internal ring buffer
    // We keep our own for STT/VAD consumers
    this.ringBuffer.clear();
    this.ringBuffer.write(data.buffer, 0, data.size);
  }

  private startRingBufferPolling(): void {
    const poll = () => {
      if (this.workletNode && this.state === 'active' || this.state === 'calibrating') {
        this.workletNode.port.postMessage({ type: 'get_ring_data' });
      }
      this.ringBufferUpdateId = requestAnimationFrame(poll);
    };
    poll();
  }

  private notifyLevelCallbacks(data: AudioLevelData): void {
    for (const cb of this.levelCallbacks) {
      try { cb(data); } catch (e) { console.error('Level callback error:', e); }
    }
  }

  private notifyVADCallbacks(speaking: boolean): void {
    for (const cb of this.vadCallbacks) {
      try { cb(speaking); } catch (e) { console.error('VAD callback error:', e); }
    }
  }

  private setState(newState: MicState): void {
    if (this.state === newState) return;
    this.state = newState;
    for (const cb of this.stateCallbacks) {
      try { cb(newState); } catch (e) { console.error('State callback error:', e); }
    }
  }

  // Public API
  onLevel(cb: (data: AudioLevelData) => void): () => void {
    this.levelCallbacks.add(cb);
    return () => this.levelCallbacks.delete(cb);
  }

  onVAD(cb: (speaking: boolean) => void): () => void {
    this.vadCallbacks.add(cb);
    return () => this.vadCallbacks.delete(cb);
  }

  onStateChange(cb: (state: MicState) => void): () => void {
    this.stateCallbacks.add(cb);
    return () => this.stateCallbacks.delete(cb);
  }

  getRingBuffer(): Float32RingBuffer { return this.ringBuffer; }
  getNoiseFloor(): number { return this.noiseFloor; }
  getAdaptiveFloor(): number { return this.adaptiveFloor; }
  getLastRMS(): number { return this.lastRMS; }
  getLastPeak(): number { return this.lastPeak; }
  getState(): MicState { return this.state; }
  getConfig(): MicDSPConfig { return { ...this.config }; }

  setGateEnabled(enabled: boolean): void {
    this.workletNode?.port.postMessage({ type: 'set_gate', payload: { enabled } });
  }

  setGateThreshold(threshold: number): void {
    this.workletNode?.port.postMessage({ type: 'set_gate', payload: { threshold } });
  }

  // Threat calculation based on TDD formula
  calculateThreatDelta(): number {
    if (this.state !== 'active' && this.state !== 'calibrating') return 0;

    let delta = 0;
    const floor = this.adaptiveFloor;

    if (this.lastPeak > this.config.clipCeiling) {
      delta += 0.08; // Clipping = immediate threat
    } else if (this.lastRMS > floor * 3.0) {
      delta += 0.03; // Loud
    } else if (this.lastRMS > floor * 1.5) {
      delta += 0.008; // Moderate
    }

    return delta;
  }

  // For STT: get recent audio (last N ms)
  getRecentAudio(ms: number): Float32Array {
    const samples = Math.floor((ms / 1000) * this.config.sampleRate);
    const available = this.ringBuffer.availableRead();
    const toRead = Math.min(samples, available);
    const out = new Float32Array(toRead);
    this.ringBuffer.peek(out, available - toRead, toRead);
    return out;
  }

  // For STT: consume audio (advance read pointer)
  consumeRecentAudio(ms: number): Float32Array {
    const samples = Math.floor((ms / 1000) * this.config.sampleRate);
    const available = this.ringBuffer.availableRead();
    const toRead = Math.min(samples, available);
    const out = new Float32Array(toRead);
    this.ringBuffer.read(out, toRead);
    return out;
  }

  async shutdown(): Promise<void> {
    if (this.ringBufferUpdateId) {
      cancelAnimationFrame(this.ringBufferUpdateId);
      this.ringBufferUpdateId = null;
    }
    this.cleanup();
    this.setState('idle');
  }

  private cleanup(): void {
    this.workletNode?.disconnect();
    this.sourceNode?.disconnect();
    this.mediaStream?.getTracks().forEach(t => t.stop());
    this.audioContext?.close();
    this.workletNode = null;
    this.sourceNode = null;
    this.mediaStream = null;
    this.audioContext = null;
    this.ringBuffer.clear();
  }
}