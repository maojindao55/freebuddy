export async function monitorMicrophoneLevel(
  deviceId: string | undefined,
  signal: AbortSignal,
  onLevel: (rms: number, peak: number) => void,
): Promise<void> {
  signal.throwIfAborted();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: deviceId ? { deviceId: { ideal: deviceId } } : true,
    video: false,
  });
  let context: AudioContext | undefined;
  let timer: number | undefined;
  const stop = () => {
    window.clearInterval(timer);
    for (const track of stream.getTracks()) track.stop();
    if (context && context.state !== "closed") void context.close().catch(() => {});
  };
  if (signal.aborted) {
    stop();
    return;
  }
  signal.addEventListener("abort", stop, { once: true });
  try {
    const AudioCtx = window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    context = new AudioCtx();
    if (context.state === "suspended") await context.resume();
    if (signal.aborted) return;
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    let peak = 0;
    timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) {
        peak = Math.max(peak, Math.abs(sample));
        sum += sample * sample;
      }
      onLevel(Math.min(1, Math.sqrt(sum / samples.length)), peak);
    }, 60);
  } catch (error) {
    signal.removeEventListener("abort", stop);
    if (!signal.aborted) stop();
    throw error;
  }
}
