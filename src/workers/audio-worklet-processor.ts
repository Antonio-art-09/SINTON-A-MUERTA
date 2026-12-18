const FRAME_SIZE = 128;
const RING_BUFFER_SECONDS = 2.0;
const SAMPLE_RATE = 48000;
const RING_BUFFER_SIZE = Math.floor(SAMPLE_RATE * RING_BUFFER_SECONDS);

interface WorkletMessage {
  type: 'config' | 'calibrate_start' | 'calibrate_end' | 'get_ring_data' | 'set_gate';
  payload?: any;
}

interface RingBufferData {
  buffer: Float32Array;
  writeIndex: number;
  size: number;
  sampleRate: number;
  timestamp: number;
}

let ringBuffer = new Float32Array(RING_BUFFER_SIZE);
let writeIndex = 0;
let bufferSize = 0;
let calibrated = false;
let noiseFloor = 0.01;
let clipCeiling = 0.95;
let gain = 1.0;
let calibrationFrames = 0;
let calibrationSum = 0;
let calibrationPeak = 0;
let gateEnabled = true;
let gateThreshold = 0.001;
let lastOutputLevel = 0;

const fftSize = 256;
const fftBuffer = new Float32Array(fftSize);
let fftWriteIndex = 0;

function computeRMS(data: Float32Array, offset: number, length: number): number {
  let sum = 0;
  for (let i = 0; i < length; i++) {
    const v = data[offset + i];
    sum += v * v;
  }
  return Math.sqrt(sum / length);
}

function computePeak(data: Float32Array, offset: number, length: number): number {
  let peak = 0;
  for (let i = 0; i < length; i++) {
    const v = Math.abs(data[offset + i]);
    if (v > peak) peak = v;
  }
  return peak;
}

function applySoftLimiter(input: Float32Array, output: Float32Array, length: number): void {
  for (let i = 0; i < length; i++) {
    let v = input[i] * gain;
    const absV = Math.abs(v);
    if (absV > clipCeiling) {
      // Soft knee limiting
      const overshoot = absV - clipCeiling;
      v = Math.sign(v) * (clipCeiling + overshoot * 0.1);
      gain *= 0.9995; // Fast attack
    } else if (gain < 1.0) {
      gain *= 1.00005; // Slow release
    }
    output[i] = v;
    lastOutputLevel = Math.max(lastOutputLevel * 0.99, absV);
  }
}

function simpleVAD(frame: Float32Array): boolean {
  // Energy-based VAD with spectral flatness hint
  const energy = computeRMS(frame, 0, frame.length);
  return energy > gateThreshold;
}

class AudioWorkletProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.port.onmessage = this.handleMessage.bind(this);
  }

  private handleMessage(event: MessageEvent<WorkletMessage>): void {
    const { type, payload } = event.data;
    switch (type) {
      case 'config':
        if (payload.noiseFloor !== undefined) noiseFloor = payload.noiseFloor;
        if (payload.clipCeiling !== undefined) clipCeiling = payload.clipCeiling;
        if (payload.gateThreshold !== undefined) gateThreshold = payload.gateThreshold;
        if (payload.gateEnabled !== undefined) gateEnabled = payload.gateEnabled;
        break;
      case 'calibrate_start':
        calibrated = false;
        calibrationFrames = 0;
        calibrationSum = 0;
        calibrationPeak = 0;
        break;
      case 'calibrate_end':
        if (calibrationFrames > 0) {
          noiseFloor = (calibrationSum / calibrationFrames) * 1.5;
          calibrated = true;
          this.port.postMessage({ type: 'calibrated', payload: { noiseFloor, peak: calibrationPeak } });
        }
        break;
      case 'get_ring_data':
        this.sendRingBufferData();
        break;
      case 'set_gate':
        if (payload.enabled !== undefined) gateEnabled = payload.enabled;
        if (payload.threshold !== undefined) gateThreshold = payload.threshold;
        break;
    }
  }

  private sendRingBufferData(): void {
    const data: RingBufferData = {
      buffer: ringBuffer.slice(), // Copy for transfer
      writeIndex,
      size: bufferSize,
      sampleRate: SAMPLE_RATE,
      timestamp: currentTime * 1000,
    };
    this.port.postMessage({ type: 'ring_data', payload: data }, [data.buffer.buffer]);
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean {
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];

    if (!input || !output) return true;

    const frameLength = input.length;

    // Write to ring buffer (mono)
    const remaining = RING_BUFFER_SIZE - writeIndex;
    if (frameLength <= remaining) {
      ringBuffer.set(input, writeIndex);
      writeIndex += frameLength;
    } else {
      ringBuffer.set(input.subarray(0, remaining), writeIndex);
      ringBuffer.set(input.subarray(remaining), 0);
      writeIndex = frameLength - remaining;
    }
    bufferSize = Math.min(bufferSize + frameLength, RING_BUFFER_SIZE);

    // Calibration mode
    if (!calibrated) {
      const rms = computeRMS(input, 0, frameLength);
      const peak = computePeak(input, 0, frameLength);
      calibrationSum += rms;
      calibrationFrames++;
      if (peak > calibrationPeak) calibrationPeak = peak;

      // Pass through during calibration
      output.set(input);
      return true;
    }

    // Apply soft limiter / anti-clipping
    applySoftLimiter(input, output, frameLength);

    // VAD for speech detection (sent to main thread periodically)
    if (gateEnabled && frameLength >= FRAME_SIZE) {
      const vadResult = simpleVAD(input);
      if (vadResult) {
        this.port.postMessage({ type: 'vad_speech', payload: { timestamp: currentTime * 1000 } });
      }
    }

    // Periodic RMS/FFT data to main thread (throttled)
    if (Math.random() < 0.02) { // ~2% of frames = ~15 Hz at 60fps
      const rms = computeRMS(output, 0, frameLength);
      const peak = computePeak(output, 0, frameLength);
      this.port.postMessage({ type: 'audio_level', payload: { rms, peak, gain, timestamp: currentTime * 1000 } });
    }

    // Fill FFT buffer for spectral analysis (optional)
    for (let i = 0; i < frameLength; i++) {
      fftBuffer[fftWriteIndex] = output[i];
      fftWriteIndex = (fftWriteIndex + 1) % fftSize;
    }

    return true;
  }
}

registerProcessor('audio-worklet-processor', AudioWorkletProcessor);

// Type augmentation for global scope
declare global {
  interface Window {
    AudioWorkletProcessor: typeof AudioWorkletProcessor;
    registerProcessor: (name: string, processorCtor: new () => AudioWorkletProcessor) => void;
    currentTime: number;
  }
}