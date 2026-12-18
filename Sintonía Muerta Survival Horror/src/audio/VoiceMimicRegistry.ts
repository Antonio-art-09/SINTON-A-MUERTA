import { Pool } from '@core/Pool';

export interface MimicProfile {
  id: string;
  name: string;
  pitchShift: number;        // semitones: -12 to +12
  formantShift: number;      // -1.0 to +1.0
  bandpass: [number, number]; // [lowHz, highHz]
  bitcrush: number;          // 0-1 (sample rate reduction factor)
  compression: number;       // 0-1 (dynamic range crush)
  reverb: { decay: number; wet: number; };
  catchphrases: string[];
  speechRate: number;        // 0.5 - 2.0
  customAudioPack?: AudioBuffer; // User-injectable, 48kHz mono, max 30s
}

export interface MimicSlot {
  profile: MimicProfile;
  audioBuffer: AudioBuffer | null;
  isPlaying: boolean;
  sourceNode: AudioBufferSourceNode | null;
  gainNode: GainNode | null;
  pitchNode: AudioBufferSourceNode | null; // For pitch shifting via playbackRate
  filterNode: BiquadFilterNode | null;
  convolverNode: ConvolverNode | null;
  compressorNode: DynamicsCompressorNode | null;
  bitcrushScriptNode: ScriptProcessorNode | null; // Legacy but works for bitcrush
}

const DEFAULT_PROFILES: MimicProfile[] = [
  {
    id: 'midnight_dj',
    name: 'Midnight DJ',
    pitchShift: -3,
    formantShift: -0.3,
    bandpass: [200, 4000],
    bitcrush: 0.15,
    compression: 0.6,
    reverb: { decay: 1.2, wet: 0.3 },
    catchphrases: [
      '...y sigues ahí, ¿verdad?',
      'La señal se debilita, oyente.',
      'Algo interfiere en la frecuencia.',
      'No apagues el receptor.',
      'La noche tiene ojos... y oídos.',
    ],
    speechRate: 0.85,
  },
  {
    id: 'breaking_news',
    name: 'Breaking News Anchor',
    pitchShift: +2,
    formantShift: +0.2,
    bandpass: [300, 3400],
    bitcrush: 0.08,
    compression: 0.8,
    reverb: { decay: 0.5, wet: 0.15 },
    catchphrases: [
      'Informamos de última hora:',
      'Confirmamos reportes de anomalía.',
      'Las autoridades recomiendan...',
      'Manténganse en sintonía.',
      'Esto no es un simulacro.',
    ],
    speechRate: 1.1,
  },
  {
    id: 'streamer_rage',
    name: 'Streamer Rage',
    pitchShift: +5,
    formantShift: +0.5,
    bandpass: [150, 5000],
    bitcrush: 0.25,
    compression: 0.4,
    reverb: { decay: 0.3, wet: 0.1 },
    catchphrases: [
      '¡¿QUÉ ERA ESO?!',
      'NO ENTRO EN PÁNICO, ¡TÚ ENTRAS EN PÁNICO!',
      'CHAT, ¿LO HABÉIS VISTO?!',
      'ESTO NO ES NORMAL, ¡DE NINGUNA MANERA!',
      '¡ME VOY, ME VOY DE VERDAD!',
    ],
    speechRate: 1.4,
  },
  {
    id: 'asmr_whisper',
    name: 'ASMR Whisper',
    pitchShift: -7,
    formantShift: -0.6,
    bandpass: [100, 8000],
    bitcrush: 0.02,
    compression: 0.2,
    reverb: { decay: 2.5, wet: 0.4 },
    catchphrases: [
      '*susurro* ¿me oyes...?',
      '*golpeteo micrófono* relájate...',
      '*respiración cerca* no hay nadie más...',
      '* papel arrugado* solo la señal...',
      '*clic lengua* duerme ya...',
    ],
    speechRate: 0.6,
  },
  {
    id: 'numbers_station',
    name: 'Numbers Station',
    pitchShift: 0,
    formantShift: 0,
    bandpass: [400, 2800],
    bitcrush: 0.35,
    compression: 0.9,
    reverb: { decay: 0.8, wet: 0.25 },
    catchphrases: [
      'Atención. Cinco. Nueve. Dos. Siete.',
      'Grupo cuarenta y tres. Repito.',
      'Clave: Alfa. Bravo. Charlie.',
      'Transmisión termina. Silencio.',
      'Tres. Uno. Cuatro. Uno. Cinco. Nueve.',
    ],
    speechRate: 0.95,
  },
];

export class VoiceMimicRegistry {
  private readonly audioContext: AudioContext;
  private readonly profiles: Map<string, MimicProfile> = new Map();
  private readonly slots: Pool<MimicSlot>;
  private readonly masterGain: GainNode;
  private readonly reverbBuffers: Map<string, AudioBuffer> = new Map();
  private activeProfileId: string = 'midnight_dj';
  private catchphraseCooldown = 0;
  private readonly catchphraseInterval = 8000; // ms between catchphrase injections

  constructor(audioContext: AudioContext) {
    this.audioContext = audioContext;

    // Master gain for all mimic output
    this.masterGain = this.audioContext.createGain();
    this.masterGain.gain.value = 0.7;
    this.masterGain.connect(this.audioContext.destination);

    // Initialize profiles
    for (const profile of DEFAULT_PROFILES) {
      this.profiles.set(profile.id, profile);
    }

    // Slot pool for concurrent playback
    this.slots = new Pool<MimicSlot>(
      () => this.createEmptySlot(),
      (slot) => this.resetSlot(slot),
      8, // initial
      16 // max
    );

    // Pre-generate reverb impulses
    this.generateReverbImpulses();
  }

  private createEmptySlot(): MimicSlot {
    return {
      profile: DEFAULT_PROFILES[0],
      audioBuffer: null,
      isPlaying: false,
      sourceNode: null,
      gainNode: null,
      pitchNode: null,
      filterNode: null,
      convolverNode: null,
      compressorNode: null,
      bitcrushScriptNode: null,
    };
  }

  private resetSlot(slot: MimicSlot): void {
    if (slot.sourceNode) {
      try { slot.sourceNode.stop(); } catch { }
      slot.sourceNode.disconnect();
      slot.sourceNode = null;
    }
    if (slot.gainNode) { slot.gainNode.disconnect(); slot.gainNode = null; }
    if (slot.filterNode) { slot.filterNode.disconnect(); slot.filterNode = null; }
    if (slot.convolverNode) { slot.convolverNode.disconnect(); slot.convolverNode = null; }
    if (slot.compressorNode) { slot.compressorNode.disconnect(); slot.compressorNode = null; }
    if (slot.bitcrushScriptNode) { slot.bitcrushScriptNode.disconnect(); slot.bitcrushScriptNode = null; }
    slot.audioBuffer = null;
    slot.isPlaying = false;
    slot.profile = DEFAULT_PROFILES[0];
  }

  private generateReverbImpulses(): void {
    const durations = [0.5, 1.0, 1.5, 2.0, 2.5];
    for (const decay of durations) {
      const length = Math.floor(this.audioContext.sampleRate * decay);
      const impulse = this.audioContext.createBuffer(2, length, this.audioContext.sampleRate);
      for (let ch = 0; ch < 2; ch++) {
        const data = impulse.getChannelData(ch);
        for (let i = 0; i < length; i++) {
          const n = length - i;
          data[i] = (Math.random() * 2 - 1) * Math.pow(n / length, 1.5);
        }
      }
      this.reverbBuffers.set(`reverb_${decay}`, impulse);
    }
  }

  // Register custom profile or override existing
  registerProfile(profile: MimicProfile): void {
    this.profiles.set(profile.id, profile);
  }

  // User injects custom audio pack (max 30s, 48kHz mono)
  async injectCustomAudioPack(profileId: string, audioFile: File | ArrayBuffer): Promise<boolean> {
    const profile = this.profiles.get(profileId);
    if (!profile) return false;

    try {
      const arrayBuffer = audioFile instanceof File ? await audioFile.arrayBuffer() : audioFile;
      const buffer = await this.audioContext.decodeAudioData(arrayBuffer.slice(0, 48000 * 30 * 2)); // Max 30s
      // Convert to mono if stereo
      let monoBuffer = buffer;
      if (buffer.numberOfChannels > 1) {
        monoBuffer = this.audioContext.createBuffer(1, buffer.length, buffer.sampleRate);
        const inputL = buffer.getChannelData(0);
        const inputR = buffer.getChannelData(1);
        const output = monoBuffer.getChannelData(0);
        for (let i = 0; i < buffer.length; i++) {
          output[i] = (inputL[i] + inputR[i]) * 0.5;
        }
      }
      // Resample to 48kHz if needed
      if (monoBuffer.sampleRate !== 48000) {
        monoBuffer = await this.resampleBuffer(monoBuffer, 48000);
      }
      profile.customAudioPack = monoBuffer;
      return true;
    } catch (e) {
      console.error('Failed to inject custom audio pack:', e);
      return false;
    }
  }

  private async resampleBuffer(buffer: AudioBuffer, targetRate: number): Promise<AudioBuffer> {
    const ratio = buffer.sampleRate / targetRate;
    const newLength = Math.round(buffer.length / ratio);
    const resampled = this.audioContext.createBuffer(1, newLength, targetRate);
    const input = buffer.getChannelData(0);
    const output = resampled.getChannelData(0);
    for (let i = 0; i < newLength; i++) {
      const srcIndex = i * ratio;
      const i0 = Math.floor(srcIndex);
      const i1 = Math.min(i0 + 1, buffer.length - 1);
      const frac = srcIndex - i0;
      output[i] = input[i0] * (1 - frac) + input[i1] * frac;
    }
    return resampled;
  }

  setActiveProfile(profileId: string): boolean {
    if (!this.profiles.has(profileId)) return false;
    this.activeProfileId = profileId;
    return true;
  }

  getActiveProfile(): MimicProfile {
    return this.profiles.get(this.activeProfileId)!;
  }

  getProfile(profileId: string): MimicProfile | undefined {
    return this.profiles.get(profileId);
  }

  getAllProfiles(): MimicProfile[] {
    return Array.from(this.profiles.values());
  }

  // Main entry: speak text through mimic DSP chain
  async speak(text: string, options: { profileId?: string; priority?: number; interrupt?: boolean } = {}): Promise<MimicSlot | null> {
    const profile = this.profiles.get(options.profileId ?? this.activeProfileId);
    if (!profile) return null;

    // Acquire slot
    const slot = this.slots.acquire();
    slot.profile = profile;
    slot.isPlaying = true;

    // Build DSP chain: Source -> PitchShift -> Filter -> Bitcrush -> Compressor -> Reverb -> Master
    const chain = this.buildDSPChain(profile);
    slot.gainNode = chain.gain;
    slot.filterNode = chain.filter;
    slot.bitcrushScriptNode = chain.bitcrush;
    slot.compressorNode = chain.compressor;
    slot.convolverNode = chain.convolver;

    // Generate speech via TTS (will be called by DialogueAnomalyEngine)
    // This method just prepares the chain; actual audio comes from TTSProcessor
    return slot;
  }

  // Feed audio buffer through mimic DSP chain (called by TTSProcessor)
  feedAudio(slot: MimicSlot, audioBuffer: AudioBuffer): void {
    if (!slot.gainNode) return;

    slot.sourceNode = this.audioContext.createBufferSource();
    slot.sourceNode.buffer = audioBuffer;
    slot.sourceNode.playbackRate.value = Math.pow(2, slot.profile.pitchShift / 12) * slot.profile.speechRate;
    slot.sourceNode.connect(slot.gainNode);

    slot.sourceNode.onended = () => {
      this.slots.release(slot);
    };

    slot.sourceNode.start(0);
  }

  // Inject catchphrase at phrase boundary
  maybeInjectCatchphrase(slot: MimicSlot, currentTime: number): boolean {
    if (currentTime < this.catchphraseCooldown) return false;
    if (Math.random() > 0.3) return false; // 30% chance per opportunity

    const profile = slot.profile;
    const phrase = profile.catchphrases[Math.floor(Math.random() * profile.catchphrases.length)];

    // Generate catchphrase audio (would use TTS in real impl)
    // For now, schedule a subtle noise burst as placeholder
    this.scheduleCatchphraseNoise(profile);

    this.catchphraseCooldown = currentTime + this.catchphraseInterval;
    return true;
  }

  private scheduleCatchphraseNoise(profile: MimicProfile): void {
    const slot = this.slots.acquire();
    slot.profile = profile;
    slot.isPlaying = true;

    const noiseBuffer = this.audioContext.createBuffer(1, Math.floor(48000 * 0.5), 48000);
    const data = noiseBuffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      data[i] = (Math.random() * 2 - 1) * 0.1 * Math.exp(-i / 4800);
    }

    const chain = this.buildDSPChain(profile);
    const source = this.audioContext.createBufferSource();
    source.buffer = noiseBuffer;
    source.connect(chain.gain);
    source.onended = () => this.slots.release(slot);
    source.start(0);
  }

  private buildDSPChain(profile: MimicProfile): {
    gain: GainNode;
    filter: BiquadFilterNode;
    bitcrush: ScriptProcessorNode | null;
    compressor: DynamicsCompressorNode;
    convolver: ConvolverNode | null;
  } {
    const gain = this.audioContext.createGain();
    gain.gain.value = 0.8;

    // Bandpass filter
    const filter = this.audioContext.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = (profile.bandpass[0] + profile.bandpass[1]) / 2;
    filter.Q.value = Math.max(0.5, (profile.bandpass[1] - profile.bandpass[0]) / filter.frequency.value);

    // Bitcrush via ScriptProcessor (legacy but functional)
    let bitcrush: ScriptProcessorNode | null = null;
    if (profile.bitcrush > 0.01) {
      bitcrush = this.audioContext.createScriptProcessor(256, 1, 1);
      const crushFactor = profile.bitcrush;
      bitcrush.onaudioprocess = (e) => {
        const input = e.inputBuffer.getChannelData(0);
        const output = e.outputBuffer.getChannelData(0);
        for (let i = 0; i < input.length; i++) {
          // Sample rate reduction + bit depth reduction
          const crushed = Math.round(input[i] * (1 / crushFactor) * 127) / 127 * crushFactor;
          output[i] = crushed;
        }
      };
    }

    // Compressor for radio dynamics
    const compressor = this.audioContext.createDynamicsCompressor();
    compressor.threshold.value = -20 * (1 - profile.compression);
    compressor.knee.value = 10;
    compressor.ratio.value = 4 + profile.compression * 16;
    compressor.attack.value = 0.003;
    compressor.release.value = 0.1;

    // Reverb
    let convolver: ConvolverNode | null = null;
    if (profile.reverb.wet > 0.01) {
      convolver = this.audioContext.createConvolver();
      const reverbKey = `reverb_${profile.reverb.decay}`;
      convolver.buffer = this.reverbBuffers.get(reverbKey) || this.reverbBuffers.values().next().value;
      const wetGain = this.audioContext.createGain();
      wetGain.gain.value = profile.reverb.wet;
      const dryGain = this.audioContext.createGain();
      dryGain.gain.value = 1 - profile.reverb.wet;

      // Connect: filter -> compressor -> (convolver -> wetGain) + dryGain -> master
      filter.connect(compressor);
      compressor.connect(dryGain);
      dryGain.connect(gain);

      compressor.connect(convolver);
      convolver.connect(wetGain);
      wetGain.connect(gain);

      return { gain, filter, bitcrush, compressor, convolver };
    }

    // No reverb path
    filter.connect(compressor);
    compressor.connect(gain);

    return { gain, filter, bitcrush, compressor, convolver };
  }

  // Connect final gain to master
  connectMaster(): GainNode {
    return this.masterGain;
  }

  setMasterVolume(volume: number): void {
    this.masterGain.gain.value = Math.max(0, Math.min(1, volume));
  }

  // Cleanup
  dispose(): void {
    this.slots.releaseAll();
    this.masterGain.disconnect();
    for (const [, buffer] of this.reverbBuffers) {
      // AudioBuffers don't need explicit disposal
    }
    this.reverbBuffers.clear();
  }
}