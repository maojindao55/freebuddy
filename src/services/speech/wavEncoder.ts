export function mergeFloat32Chunks(chunks: readonly Float32Array[]): Float32Array {
  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.length;
  }
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/**
 * Resamples mono Float32 PCM samples to targetRate using box-filter averaging
 * when downsampling and linear interpolation when upsampling.
 */
export function downsampleFloat32(
  samples: Float32Array,
  sourceRate: number,
  targetRate: number
): Float32Array {
  if (
    !samples.length ||
    sourceRate <= 0 ||
    targetRate <= 0 ||
    sourceRate === targetRate
  ) {
    return samples;
  }

  if (targetRate > sourceRate) {
    const ratio = sourceRate / targetRate;
    const outLength = Math.max(1, Math.round(samples.length / ratio));
    const out = new Float32Array(outLength);
    for (let i = 0; i < outLength; i += 1) {
      const pos = i * ratio;
      const left = Math.floor(pos);
      const right = Math.min(samples.length - 1, left + 1);
      const frac = pos - left;
      out[i] = samples[left] * (1 - frac) + samples[right] * frac;
    }
    return out;
  }

  const ratio = sourceRate / targetRate;
  const outLength = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLength);

  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < outLength) {
    const nextOffsetBuffer = Math.min(
      samples.length,
      Math.round((offsetResult + 1) * ratio)
    );
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i += 1) {
      accum += samples[i];
      count += 1;
    }
    out[offsetResult] = count > 0 ? accum / count : 0;
    offsetResult += 1;
    offsetBuffer = nextOffsetBuffer;
  }
  return out;
}

/**
 * Encodes mono Float32 PCM (-1..1) into a standard 16-bit PCM RIFF/WAVE file.
 */
export function encodePcm16Wav(
  samples: Float32Array,
  sampleRate = 16000
): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const dataLength = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * bytesPerSample, true);
  view.setUint16(32, numChannels * bytesPerSample, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(offset, int16, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

export function computeRmsLevel(samples: Float32Array): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    sum += samples[i] * samples[i];
  }
  return Math.min(1, Math.sqrt(sum / samples.length));
}

export function computePeakLevel(samples: Float32Array): number {
  if (!samples.length) return 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
  }
  return Math.min(1, peak);
}

export function normalizeWaveformLevel(rms: number, noiseFloor = 0.008): number {
  if (!Number.isFinite(rms) || rms <= noiseFloor) return 0;
  return Math.min(1, Math.pow((rms - noiseFloor) * 10, 0.72));
}

/**
 * Downmixes multi-channel Float32 buffers to mono while ignoring completely
 * silent dead channels when at least one active channel carries signal.
 */
export function mixChannelsToMono(channels: readonly Float32Array[]): Float32Array {
  if (!channels.length) return new Float32Array(0);
  if (channels.length === 1) {
    return new Float32Array(channels[0]);
  }
  const active = channels.filter((ch) => computePeakLevel(ch) >= 1e-4);
  const selected = active.length > 0 ? active : channels;
  const minLength = selected.reduce(
    (min, ch) => Math.min(min, ch.length),
    selected[0]?.length ?? 0
  );
  if (minLength <= 0) return new Float32Array(0);
  const out = new Float32Array(minLength);
  const count = selected.length;
  for (let i = 0; i < minLength; i += 1) {
    let sum = 0;
    for (let c = 0; c < count; c += 1) {
      sum += selected[c][i];
    }
    out[i] = sum / count;
  }
  return out;
}
