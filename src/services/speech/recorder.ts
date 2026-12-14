import {
  computePeakLevel,
  computeRmsLevel,
  downsampleFloat32,
  encodePcm16Wav,
  mergeFloat32Chunks,
  mixChannelsToMono,
} from "./wavEncoder";

export const SPEECH_TARGET_SAMPLE_RATE = 16000;
export const SPEECH_DEFAULT_MAX_DURATION_SEC = 115;

export interface SpeechRecorderOptions {
  maxDurationSec?: number;
  deviceId?: string;
  signal?: AbortSignal;
  onElapsed?: (elapsedMs: number) => void;
  onLevel?: (rms: number) => void;
  onAutoStop?: () => void;
}

export interface SpeechRecordingOutput {
  wav: Uint8Array;
  durationMs: number;
  peak: number;
  rms: number;
}

function encodeRecording(samples: Float32Array): SpeechRecordingOutput {
  return {
    wav: encodePcm16Wav(samples, SPEECH_TARGET_SAMPLE_RATE),
    durationMs: samples.length * 1000 / SPEECH_TARGET_SAMPLE_RATE,
    peak: computePeakLevel(samples),
    rms: computeRmsLevel(samples),
  };
}

function pickSupportedRecorderMime(): string | undefined {
  if (
    typeof MediaRecorder === "undefined" ||
    typeof MediaRecorder.isTypeSupported !== "function"
  ) {
    return undefined;
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/ogg;codecs=opus",
    "audio/webm",
  ];
  return candidates.find((mime) => MediaRecorder.isTypeSupported(mime));
}

export class SpeechRecorder {
  private stream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private analyserNode: AnalyserNode | null = null;
  private pcmNode: AudioWorkletNode | ScriptProcessorNode | null = null;
  private muteGainNode: GainNode | null = null;
  private mediaRecorder: MediaRecorder | null = null;
  private recordedMimeType = "";
  private encodedChunks: Blob[] = [];
  private elapsedTimer: number | null = null;
  private levelTimer: number | null = null;
  private pcmChunks: Float32Array[] = [];
  private pcmSampleCount = 0;
  private sampleRate = 48000;
  private startedAt = 0;
  private active = false;
  private autoStopFired = false;

  get isRecording(): boolean {
    return this.active;
  }

  async start(options: SpeechRecorderOptions = {}): Promise<void> {
    options.signal?.throwIfAborted();
    if (this.active) {
      throw new Error("Recorder already active");
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone capture is unavailable in this environment");
    }

    const maxDurationSec = options.maxDurationSec ?? SPEECH_DEFAULT_MAX_DURATION_SEC;
    const deviceId = options.deviceId?.trim();
    const audioConstraint: MediaTrackConstraints | boolean = deviceId
      ? { deviceId: { ideal: deviceId } }
      : true;

    this.encodedChunks = [];
    this.pcmChunks = [];
    this.pcmSampleCount = 0;
    this.recordedMimeType = "";
    this.autoStopFired = false;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraint,
      video: false,
    });

    try {
      this.stream = stream;
      options.signal?.throwIfAborted();
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const audioContext = new AudioCtx();
      this.audioContext = audioContext;
      if (audioContext.state === "suspended") {
        await audioContext.resume();
      }
      const worklet = await this.createPcmWorklet(audioContext);
      options.signal?.throwIfAborted();

      this.sampleRate = audioContext.sampleRate;
      this.startedAt = Date.now();
      this.active = true;

      if (typeof MediaRecorder !== "undefined") {
        try {
          const preferredMime = pickSupportedRecorderMime();
          const recorder = preferredMime
            ? new MediaRecorder(stream, { mimeType: preferredMime })
            : new MediaRecorder(stream);
          this.recordedMimeType = recorder.mimeType || preferredMime || "audio/webm";
          recorder.ondataavailable = (event) => {
            if (event.data && event.data.size > 0) {
              this.encodedChunks.push(event.data);
            }
          };
          recorder.start(250);
          this.mediaRecorder = recorder;
        } catch {
          this.mediaRecorder = null;
          this.encodedChunks = [];
        }
      }

      if (worklet || !this.mediaRecorder) {
        this.attachPcmCapture(audioContext, stream, worklet);
      }

      if (
        options.onLevel &&
        typeof audioContext.createAnalyser === "function" &&
        typeof audioContext.createMediaStreamSource === "function"
      ) {
        this.attachLevelMeter(audioContext, stream, options.onLevel);
      }

      this.elapsedTimer = window.setInterval(() => {
        if (!this.active) return;
        const elapsedMs = Date.now() - this.startedAt;
        options.onElapsed?.(elapsedMs);
        if (!this.autoStopFired && elapsedMs >= maxDurationSec * 1000) {
          this.autoStopFired = true;
          options.onAutoStop?.();
        }
      }, 200);
    } catch (err) {
      this.active = false;
      await this.teardown();
      throw err;
    }
  }

  private async createPcmWorklet(audioContext: AudioContext): Promise<AudioWorkletNode | null> {
    if (!audioContext.audioWorklet || typeof AudioWorkletNode === "undefined") return null;
    try {
      const moduleUrl = new URL("./pcmCapture.worklet.js", import.meta.url);
      await audioContext.audioWorklet.addModule(moduleUrl.href);
      return new AudioWorkletNode(audioContext, "freebuddy-speech-pcm", {
        channelCount: 1,
        channelCountMode: "explicit",
      });
    } catch {
      return null;
    }
  }

  private appendPcm(samples: Float32Array): void {
    if (!this.active) return;
    const resampled = downsampleFloat32(samples, this.sampleRate, SPEECH_TARGET_SAMPLE_RATE);
    this.pcmChunks.push(resampled);
    this.pcmSampleCount += resampled.length;
  }

  private attachPcmCapture(
    audioContext: AudioContext,
    stream: MediaStream,
    worklet: AudioWorkletNode | null
  ): void {
    const sourceNode = this.sourceNode ?? audioContext.createMediaStreamSource(stream);
    const muteGainNode = audioContext.createGain();
    muteGainNode.gain.value = 0;
    let pcmNode: AudioWorkletNode | ScriptProcessorNode;

    if (worklet) {
      worklet.port.onmessage = (event: MessageEvent<Float32Array>) => this.appendPcm(event.data);
      pcmNode = worklet;
    } else {
      const channelCount = Math.max(1, Math.min(8, sourceNode.channelCount || 2));
      const processor = audioContext.createScriptProcessor(4096, channelCount, 1);
      processor.onaudioprocess = (event) => {
        const channels: Float32Array[] = [];
        for (let ch = 0; ch < event.inputBuffer.numberOfChannels; ch += 1) {
          channels.push(event.inputBuffer.getChannelData(ch));
        }
        this.appendPcm(mixChannelsToMono(channels));
      };
      pcmNode = processor;
    }

    this.sourceNode = sourceNode;
    this.pcmNode = pcmNode;
    this.muteGainNode = muteGainNode;
    sourceNode.connect(pcmNode);
    pcmNode.connect(muteGainNode);
    muteGainNode.connect(audioContext.destination);
  }

  private attachLevelMeter(
    audioContext: AudioContext,
    stream: MediaStream,
    onLevel: (rms: number) => void
  ): void {
    const sourceNode = this.sourceNode ?? audioContext.createMediaStreamSource(stream);
    this.sourceNode = sourceNode;
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 1024;
    sourceNode.connect(analyser);
    this.analyserNode = analyser;
    const samples = new Float32Array(analyser.fftSize);
    this.levelTimer = window.setInterval(() => {
      if (!this.active || !this.analyserNode) return;
      this.analyserNode.getFloatTimeDomainData(samples);
      onLevel(computeRmsLevel(samples));
    }, 75);
  }

  private readPcm(fromSample = 0): Float32Array {
    const remaining: Float32Array[] = [];
    let offset = 0;
    for (const chunk of this.pcmChunks) {
      const end = offset + chunk.length;
      if (end > fromSample) remaining.push(chunk.subarray(Math.max(0, fromSample - offset)));
      offset = end;
    }
    return mergeFloat32Chunks(remaining);
  }

  private async readRecordedSamples(): Promise<Float32Array> {
    let sourceRate = this.sampleRate;
    let mono: Float32Array = new Float32Array(0);
    const audioContext = this.audioContext;

    if (audioContext && this.encodedChunks.length > 0) {
      const blob = new Blob(this.encodedChunks, {
        type: this.recordedMimeType || "audio/webm",
      });
      try {
        const decoded = await audioContext.decodeAudioData(await blob.arrayBuffer());
        const channels: Float32Array[] = [];
        for (let ch = 0; ch < decoded.numberOfChannels; ch += 1) {
          channels.push(decoded.getChannelData(ch));
        }
        mono = mixChannelsToMono(channels);
        sourceRate = decoded.sampleRate;
      } catch {
        // An unfinished MediaRecorder container may need another chunk before decoding.
      }
    }

    return mono.length ? downsampleFloat32(mono, sourceRate, SPEECH_TARGET_SAMPLE_RATE) : this.readPcm();
  }

  async snapshot(fromSample: number): Promise<SpeechRecordingOutput & { endSample: number }> {
    if (this.active && this.pcmNode) {
      const samples = this.readPcm(fromSample);
      return { ...encodeRecording(samples), endSample: this.pcmSampleCount };
    }
    const samples = this.active ? await this.readRecordedSamples() : new Float32Array(0);
    return { ...encodeRecording(samples.subarray(fromSample)), endSample: samples.length };
  }

  async stop(): Promise<SpeechRecordingOutput> {
    if (!this.active) return encodeRecording(new Float32Array(0));
    this.active = false;
    const recorder = this.mediaRecorder;
    this.mediaRecorder = null;
    const stopped = recorder ? this.stopMediaRecorder(recorder) : undefined;
    this.teardownNodes();

    try {
      await stopped;
      return encodeRecording(await this.readRecordedSamples());
    } finally {
      this.encodedChunks = [];
      this.pcmChunks = [];
      this.pcmSampleCount = 0;
      await this.teardown();
    }
  }

  cancel(): void {
    this.active = false;
    this.encodedChunks = [];
    this.pcmChunks = [];
    this.pcmSampleCount = 0;
    if (this.mediaRecorder && this.mediaRecorder.state !== "inactive") {
      this.mediaRecorder.ondataavailable = null;
      try {
        this.mediaRecorder.stop();
      } catch {
        // ignore stop error during cancel
      }
    }
    this.mediaRecorder = null;
    void this.teardown();
  }

  private async stopMediaRecorder(recorder: MediaRecorder): Promise<void> {
    if (recorder.state === "inactive") return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(safetyTimer);
        resolve();
      };
      const safetyTimer = window.setTimeout(done, 1500);
      recorder.onstop = () => done();
      recorder.onerror = () => done();
      try {
        recorder.stop();
      } catch {
        done();
      }
    });
  }

  private clearTimers(): void {
    if (this.elapsedTimer !== null) {
      window.clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
    if (this.levelTimer !== null) {
      window.clearInterval(this.levelTimer);
      this.levelTimer = null;
    }
  }

  private teardownNodes(): void {
    this.clearTimers();
    if (this.pcmNode) {
      if ("port" in this.pcmNode) {
        this.pcmNode.port.onmessage = null;
        this.pcmNode.port.close();
      } else {
        this.pcmNode.onaudioprocess = null;
      }
      try {
        this.pcmNode.disconnect();
      } catch {
        // ignore disconnect errors during cleanup
      }
      this.pcmNode = null;
    }
    if (this.analyserNode) {
      try {
        this.analyserNode.disconnect();
      } catch {
        // ignore disconnect errors during cleanup
      }
      this.analyserNode = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // ignore
      }
      this.sourceNode = null;
    }
    if (this.muteGainNode) {
      try {
        this.muteGainNode.disconnect();
      } catch {
        // ignore
      }
      this.muteGainNode = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      this.stream = null;
    }
  }

  private async teardown(): Promise<void> {
    this.teardownNodes();
    if (this.audioContext) {
      const ctx = this.audioContext;
      this.audioContext = null;
      if (ctx.state !== "closed") {
        await ctx.close().catch(() => {});
      }
    }
  }
}
