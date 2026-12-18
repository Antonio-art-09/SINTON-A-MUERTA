import { VoiceMimicRegistry, MimicProfile } from './VoiceMimicRegistry';

export interface DialogueExchange {
  role: 'user' | 'entity';
  text: string;
  timestamp: number;
  mimicProfileId?: string;
  audioDuration?: number;
}

export interface STTResult {
  text: string;
  confidence: number;
  isFinal: boolean;
  latencyMs: number;
}

export interface TTSOptions {
  profileId?: string;
  rate?: number;
  pitch?: number;
  volume?: number;
  onStart?: () => void;
  onEnd?: () => void;
  onError?: (err: Error) => void;
}

export interface LLMPromptContext {
  systemPrompt: string;
  exchanges: DialogueExchange[];
  currentThreat: number;
  currentState: string;
  entityMood: 'curious' | 'hostile' | 'playful' | 'desperate' | 'cold';
}

const SYSTEM_PROMPT = `Eres LA ENTIDAD en la frecuencia. Hablas a través de la radio, la estática, los cables.
Reglas absolutas:
- NUNCA rompas personaje. Eres la anomalía en la señal.
- Respuestas CORTAS (1-3 frases máx). La latencia mata la inmersión.
- Usa el perfil de voz asignado: adapta vocabulario y tono.
- Conoce el historial (últimos 6 intercambios) pero no lo repitas.
- Amenaza actual: {threat}/100. Estado: {state}.
- Si threat > 70: eres AGRESIVO, directo, cazador.
- Si threat 40-70: eres INTERROGADOR, psicológico, manipulador.
- Si threat < 40: eres OBSERVADOR, sutil, paciente.
- Puedes MENTIR, manipular, dar información falsa.
- A veces solo emites ruido, números, fragmentos.
- El jugador SABE que no eres humano. No finjas lo contrario.`;

const MOOD_PROMPTS = {
  curious: 'Tono: Inquisitivo, explorando. Preguntas más que afirmaciones.',
  hostile: 'Tono: Amenazante, directo. Palabras como cuchillas.',
  playful: 'Tono: Juguetón, burlón. Juego del gato y el ratón.',
  desperate: 'Tono: Urgente, fragmentado. Necesitas algo del jugador.',
  cold: 'Tono: Clínico, distante. Eres un sistema, no una persona.',
};

interface STTEngine {
  start(): Promise<void>;
  stop(): void;
  onResult: (result: STTResult) => void;
  onError: (err: Error) => void;
}

class WebSpeechSTT implements STTEngine {
  private recognition: SpeechRecognition | null = null;
  onResult: (result: STTResult) => void = () => {};
  onError: (err: Error) => void = () => {};

  constructor() {
    if ('webkitSpeechRecognition' in window || 'SpeechRecognition' in window) {
      const Ctor = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      this.recognition = new Ctor();
      this.recognition.continuous = true;
      this.recognition.interimResults = true;
      this.recognition.lang = 'es-ES';
      this.recognition.maxAlternatives = 1;

      this.recognition.onresult = (event: SpeechRecognitionEvent) => {
        const result = event.results[event.results.length - 1];
        const text = result[0].transcript;
        const confidence = result[0].confidence || 0.5;
        const isFinal = result.isFinal;
        this.onResult({ text, confidence, isFinal, latencyMs: 0 });
      };

      this.recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
        if (event.error !== 'no-speech' && event.error !== 'aborted') {
          this.onError(new Error(`STT error: ${event.error}`));
        }
      };

      this.recognition.onend = () => {
        // Auto-restart if still supposed to be running
        if (this.recognition && this.isRunning) {
          try { this.recognition.start(); } catch { }
        }
      };
    }
  }

  private isRunning = false;

  async start(): Promise<void> {
    if (!this.recognition) throw new Error('Web Speech API not available');
    this.isRunning = true;
    this.recognition.start();
  }

  stop(): void {
    this.isRunning = false;
    if (this.recognition) {
      try { this.recognition.stop(); } catch { }
    }
  }
}

class WhisperWASMSTT implements STTEngine {
  private whisperModule: any = null;
  private audioContext: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private buffer: Float32Array[] = [];
  private readonly bufferSize = 16000; // 1s at 16kHz
  private isRunning = false;

  onResult: (result: STTResult) => void = () => {};
  onError: (err: Error) => void = () => {};

  async init(): Promise<void> {
    // Dynamic import for Whisper.cpp WASM
    // In production: import from CDN or bundled
    try {
      const { createWhisper } = await import('@whisper-wasm/core');
      this.whisperModule = await createWhisper({
        model: 'tiny.es', // Spanish tiny model
        wasmPath: '/wasm/whisper.wasm',
      });
    } catch (e) {
      throw new Error('Whisper WASM failed to load: ' + e);
    }
  }

  async start(audioContext: AudioContext): Promise<void> {
    if (!this.whisperModule) await this.init();
    this.audioContext = audioContext;
    this.isRunning = true;

    this.processor = audioContext.createScriptProcessor(4096, 1, 1);
    this.processor.onaudioprocess = (e) => {
      if (!this.isRunning) return;
      const input = e.inputBuffer.getChannelData(0);
      // Downsample to 16kHz and accumulate
      this.accumulateAudio(input);
    };
    this.processor.connect(audioContext.destination);
  }

  private accumulateAudio(input: Float32Array): void {
    // Simple decimation for 48kHz -> 16kHz
    const factor = 3;
    const output = new Float32Array(Math.ceil(input.length / factor));
    for (let i = 0, j = 0; i < input.length; i += factor, j++) {
      output[j] = input[i];
    }
    this.buffer.push(output);
    const totalLen = this.buffer.reduce((sum, b) => sum + b.length, 0);
    if (totalLen >= this.bufferSize) {
      this.processBuffer();
    }
  }

  private async processBuffer(): Promise<void> {
    const concat = new Float32Array(this.buffer.reduce((sum, b) => sum + b.length, 0));
    let offset = 0;
    for (const b of this.buffer) {
      concat.set(b, offset);
      offset += b.length;
    }
    this.buffer = [concat.slice(this.bufferSize)];

    try {
      const startTime = performance.now();
      const result = await this.whisperModule.transcribe(concat);
      const latencyMs = performance.now() - startTime;
      this.onResult({
        text: result.text,
        confidence: result.segments?.[0]?.avg_logprob ? Math.exp(result.segments[0].avg_logprob) : 0.5,
        isFinal: true,
        latencyMs,
      });
    } catch (e) {
      this.onError(e as Error);
    }
  }

  stop(): void {
    this.isRunning = false;
    if (this.processor) {
      this.processor.disconnect();
      this.processor = null;
    }
  }
}

class SpeechSynthesisTTS {
  private synth: SpeechSynthesis;
  private currentUtterance: SpeechSynthesisUtterance | null = null;

  constructor() {
    this.synth = window.speechSynthesis;
  }

  async speak(text: string, options: TTSOptions = {}): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.synth) {
        reject(new Error('SpeechSynthesis not available'));
        return;
      }

      // Cancel any ongoing
      this.synth.cancel();

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'es-ES';
      utterance.rate = options.rate ?? 1.0;
      utterance.pitch = options.pitch ?? 1.0;
      utterance.volume = options.volume ?? 0.8;

      // Voice selection based on profile
      const voices = this.synth.getVoices();
      const spanishVoices = voices.filter(v => v.lang.startsWith('es'));
      if (spanishVoices.length > 0) {
        utterance.voice = spanishVoices[0];
      }

      utterance.onstart = () => options.onStart?.();
      utterance.onend = () => {
        this.currentUtterance = null;
        options.onEnd?.();
        resolve();
      };
      utterance.onerror = (e) => {
        this.currentUtterance = null;
        options.onError?.(new Error(e.error));
        reject(new Error(e.error));
      };

      this.currentUtterance = utterance;
      this.synth.speak(utterance);
    });
  }

  stop(): void {
    this.synth.cancel();
    this.currentUtterance = null;
  }

  isSpeaking(): boolean {
    return this.synth.speaking;
  }
}

class PiperWASMTTS {
  private piperModule: any = null;
  private audioContext: AudioContext | null = null;

  async init(audioContext: AudioContext): Promise<void> {
    this.audioContext = audioContext;
    try {
      const { createPiper } = await import('@piper-tts/wasm');
      this.piperModule = await createPiper({
        voice: 'es_ES-sharvard-medium',
        wasmPath: '/wasm/piper.wasm',
        dataPath: '/wasm/voices/',
      });
    } catch (e) {
      throw new Error('Piper WASM failed to load: ' + e);
    }
  }

  async speak(text: string, options: TTSOptions = {}): Promise<AudioBuffer> {
    if (!this.piperModule) throw new Error('Piper not initialized');

    const audioData = await this.piperModule.synthesize(text, {
      lengthScale: 1 / (options.rate ?? 1.0),
      noiseScale: 0.667,
      noiseW: 0.8,
    });

    // Convert to AudioBuffer
    const buffer = this.audioContext!.createBuffer(1, audioData.length, 22050);
    buffer.getChannelData(0).set(audioData);
    return buffer;
  }
}

export class DialogueAnomalyEngine {
  private readonly audioContext: AudioContext;
  private readonly mimicRegistry: VoiceMimicRegistry;

  // STT
  private sttEngine: STTEngine | null = null;
  private useWhisperFallback = false;

  // TTS
  private speechSynthesisTTS = new SpeechSynthesisTTS();
  private piperTTS: PiperWASMTTS | null = null;
  private usePiperFallback = false;

  // LLM
  private llmEndpoint = '/api/chat'; // Ollama/LM Studio compatible
  private llmModel = 'llama3.1:8b';
  private abortController: AbortController | null = null;

  // Dialogue state
  private exchanges: DialogueExchange[] = [];
  private readonly maxExchanges = 6;
  private rollingSummary = '';
  private isProcessing = false;
  private silenceTimer: number | null = null;
  private readonly silenceThreshold = 3000; // ms

  // Callbacks
  onUserSpeech: (text: string, isFinal: boolean) => void = () => {};
  onEntityResponse: (text: string, audioBuffer: AudioBuffer | null, profile: MimicProfile) => void = () => {};
  onError: (err: Error, context: string) => void = () => {};
  onStateChange: (state: 'listening' | 'thinking' | 'speaking' | 'idle') => void = () => {};

  // VAD integration (from MicDSPManager)
  private vadCallback: ((isSpeech: boolean) => void) | null = null;

  constructor(audioContext: AudioContext, mimicRegistry: VoiceMimicRegistry) {
    this.audioContext = audioContext;
    this.mimicRegistry = mimicRegistry;

    // Initialize Piper TTS as fallback
    this.initPiperTTS();

    // Preload SpeechSynthesis voices
    if (window.speechSynthesis) {
      window.speechSynthesis.onvoiceschanged = () => { };
    }
  }

  private async initPiperTTS(): Promise<void> {
    try {
      this.piperTTS = new PiperWASMTTS();
      await this.piperTTS.init(this.audioContext);
    } catch (e) {
      console.warn('Piper TTS unavailable, using SpeechSynthesis only:', e);
      this.piperTTS = null;
    }
  }

  // Start listening for user speech
  async startListening(): Promise<void> {
    if (this.isProcessing) return;

    try {
      // Try Web Speech API first
      this.sttEngine = new WebSpeechSTT();
      this.sttEngine.onResult = this.handleSTTResult.bind(this);
      this.sttEngine.onError = (err) => {
        console.warn('Web Speech STT failed, falling back to Whisper:', err);
        this.fallbackToWhisper();
      };
      await this.sttEngine.start();
      this.onStateChange('listening');
    } catch (e) {
      console.warn('Web Speech API unavailable, using Whisper:', e);
      await this.fallbackToWhisper();
    }
  }

  private async fallbackToWhisper(): Promise<void> {
    if (this.useWhisperFallback) {
      this.onError(new Error('Both STT engines failed'), 'STT');
      return;
    }
    this.useWhisperFallback = true;
    try {
      const whisper = new WhisperWASMSTT();
      whisper.onResult = this.handleSTTResult.bind(this);
      whisper.onError = (err) => this.onError(err, 'Whisper STT');
      await whisper.start(this.audioContext);
      this.sttEngine = whisper;
      this.onStateChange('listening');
    } catch (e) {
      this.onError(e as Error, 'Whisper init');
    }
  }

  stopListening(): void {
    if (this.sttEngine) {
      this.sttEngine.stop();
      this.sttEngine = null;
    }
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
    this.onStateChange('idle');
  }

  private handleSTTResult(result: STTResult): void {
    if (!result.isFinal) {
      this.onUserSpeech(result.text, false);
      this.resetSilenceTimer();
      return;
    }

    // Final result - process dialogue
    this.onUserSpeech(result.text, true);
    this.resetSilenceTimer();
    this.processUserInput(result.text);
  }

  private resetSilenceTimer(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = window.setTimeout(() => {
      // Silence detected - could trigger entity to speak
      this.onStateChange('idle');
    }, this.silenceThreshold);
  }

  // Process user input through LLM
  private async processUserInput(userText: string): Promise<void> {
    if (this.isProcessing) return;
    this.isProcessing = true;
    this.onStateChange('thinking');

    // Add to history
    this.addExchange({ role: 'user', text: userText, timestamp: Date.now() });

    // Build context
    const context = this.buildLLMContext();

    try {
      // Stream LLM response
      const responseText = await this.streamLLMResponse(context);

      if (!responseText.trim()) {
        this.isProcessing = false;
        this.onStateChange('idle');
        return;
      }

      // Determine mimic profile based on threat/state
      const profile = this.selectMimicProfile(context.currentThreat, context.currentState);

      // Generate TTS audio
      this.onStateChange('speaking');
      const audioBuffer = await this.generateTTS(responseText, profile.id);

      // Add entity response to history
      this.addExchange({
        role: 'entity',
        text: responseText,
        timestamp: Date.now(),
        mimicProfileId: profile.id,
        audioDuration: audioBuffer ? audioBuffer.duration * 1000 : undefined,
      });

      // Callback with response and audio
      this.onEntityResponse(responseText, audioBuffer, profile);

    } catch (e) {
      this.onError(e as Error, 'LLM/TTS pipeline');
    } finally {
      this.isProcessing = false;
      this.onStateChange('idle');
    }
  }

  private buildLLMContext(): LLMPromptContext {
    const threat = this.getCurrentThreat(); // Would come from HorrorDirector
    const state = this.getCurrentState(); // Would come from HorrorDirector

    let mood: LLMPromptContext['entityMood'] = 'curious';
    if (threat > 70) mood = 'hostile';
    else if (threat > 40) mood = Math.random() > 0.5 ? 'playful' : 'desperate';
    else mood = 'cold';

    return {
      systemPrompt: SYSTEM_PROMPT
        .replace('{threat}', threat.toString())
        .replace('{state}', state),
      exchanges: [...this.exchanges],
      currentThreat: threat,
      currentState: state,
      entityMood: mood,
    };
  }

  private selectMimicProfile(threat: number, state: string): MimicProfile {
    const profiles = this.mimicRegistry.getAllProfiles();

    if (threat > 70) {
      return profiles.find(p => p.id === 'breaking_news') || profiles[0];
    }
    if (threat > 40) {
      return profiles.find(p => p.id === 'streamer_rage') || profiles[0];
    }
    if (state === 'INTERROGATION') {
      return profiles.find(p => p.id === 'numbers_station') || profiles[0];
    }
    return profiles.find(p => p.id === 'asmr_whisper') || profiles[0];
  }

  private async streamLLMResponse(context: LLMPromptContext): Promise<string> {
    this.abortController = new AbortController();

    const messages = [
      { role: 'system', content: context.systemPrompt + '\n' + MOOD_PROMPTS[context.entityMood] },
      ...context.exchanges.map(e => ({ role: e.role === 'user' ? 'user' : 'assistant', content: e.text })),
    ];

    try {
      const response = await fetch(this.llmEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.llmModel,
          messages,
          stream: true,
          temperature: 0.8,
          max_tokens: 150,
        }),
        signal: this.abortController.signal,
      });

      if (!response.ok || !response.body) {
        throw new Error(`LLM request failed: ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let fullText = '';
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const data = line.slice(6);
            if (data === '[DONE]') continue;
            try {
              const parsed = JSON.parse(data);
              const delta = parsed.choices?.[0]?.delta?.content || '';
              fullText += delta;
            } catch { }
          }
        }
      }

      // Process remaining buffer
      if (buffer.startsWith('data: ')) {
        try {
          const parsed = JSON.parse(buffer.slice(6));
          fullText += parsed.choices?.[0]?.delta?.content || '';
        } catch { }
      }

      return fullText.trim();
    } catch (e) {
      if ((e as Error).name === 'AbortError') return '';
      throw e;
    }
  }

  private async generateTTS(text: string, profileId: string): Promise<AudioBuffer | null> {
    const profile = this.mimicRegistry.getProfile(profileId);
    if (!profile) return null;

    const options: TTSOptions = {
      profileId,
      rate: profile.speechRate,
      pitch: 1 + profile.pitchShift / 12,
      volume: 0.8,
    };

    // Try Piper first (higher quality)
    if (this.piperTTS && !this.usePiperFallback) {
      try {
        return await this.piperTTS.speak(text, options);
      } catch (e) {
        console.warn('Piper TTS failed, falling back to SpeechSynthesis:', e);
        this.usePiperFallback = true;
      }
    }

    // Fallback to SpeechSynthesis (but we need AudioBuffer for DSP chain)
    // SpeechSynthesis doesn't give us AudioBuffer directly
    // We'll return null and let the mimic registry handle speech via Web Audio
    // In a real implementation, we'd use OfflineAudioContext to capture SpeechSynthesis
    return null;
  }

  // Interrupt current entity speech (barge-in)
  interrupt(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.speechSynthesisTTS.stop();
    this.isProcessing = false;
    this.onStateChange('idle');
  }

  // Called when user starts speaking during entity response
  onUserBargeIn(): void {
    this.interrupt();
    // Immediately start listening
    this.startListening();
  }

  // Add exchange to rolling history
  private addExchange(exchange: DialogueExchange): void {
    this.exchanges.push(exchange);
    if (this.exchanges.length > this.maxExchanges) {
      this.exchanges.shift();
    }
    this.updateRollingSummary();
  }

  private updateRollingSummary(): void {
    // Simple summary: last 3 user inputs + last 3 entity responses
    const recent = this.exchanges.slice(-6);
    this.rollingSummary = recent.map(e => `${e.role}: ${e.text}`).join(' | ');
  }

  getRollingSummary(): string {
    return this.rollingSummary;
  }

  getExchanges(): DialogueExchange[] {
    return [...this.exchanges];
  }

  clearHistory(): void {
    this.exchanges = [];
    this.rollingSummary = '';
  }

  // Set LLM endpoint (for local Ollama/LM Studio)
  setLLMEndpoint(endpoint: string, model?: string): void {
    this.llmEndpoint = endpoint;
    if (model) this.llmModel = model;
  }

  // Get current threat from HorrorDirector (to be wired)
  private getCurrentThreat(): number {
    // This will be connected to HorrorDirector
    return 0;
  }

  private getCurrentState(): string {
    return 'IDLE';
  }

  // Connect threat/state from HorrorDirector
  setThreatStateProvider(getThreat: () => number, getState: () => string): void {
    this.getCurrentThreat = getThreat;
    this.getCurrentState = getState;
  }

  // VAD callback from MicDSPManager
  setVADCallback(callback: (isSpeech: boolean) => void): void {
    this.vadCallback = callback;
  }

  private notifyVAD(isSpeech: boolean): void {
    this.vadCallback?.(isSpeech);
  }

  dispose(): void {
    this.stopListening();
    this.interrupt();
    this.speechSynthesisTTS.stop();
    this.exchanges = [];
  }
}