// Lightweight G.711 mu-law codec and binary packet framing for push-to-talk
// voice chat over the existing room WebSocket.
//
// Client -> Server frame (Uint8Array):
//   [0] = VOICE_MAGIC (0x56 = 'V')
//   [1] = flags (bit 0 = VOICE_FLAG_END)
//   [2..] = mu-law encoded 16 kHz mono samples (1 byte/sample)
//
// Server -> Client frame (Uint8Array):
//   [0] = VOICE_MAGIC (0x56 = 'V')
//   [1] = flags
//   [2..3] = sender player id (uint16 little-endian)
//   [4..] = mu-law encoded 16 kHz mono samples

export const VOICE_MAGIC = 0x56; // 'V'
export const VOICE_FLAG_END = 1;
export const VOICE_SAMPLE_RATE = 16000;
export const VOICE_MAX_BYTES = 2048;

const MU_BIAS = 0x84;
const MU_CLIP = 32635;

export function encodeMuLawSample(f) {
  let s = Math.max(-1, Math.min(1, f)) * 32767;
  let sign = 0;
  if (s < 0) { sign = 0x80; s = -s; }
  if (s > MU_CLIP) s = MU_CLIP;
  s += MU_BIAS;
  let exp = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exp > 0; exp--, mask >>= 1) { /* find segment */ }
  const mant = (s >> (exp + 3)) & 0x0f;
  return (~(sign | (exp << 4) | mant)) & 0xff;
}

export const MU_DECODE_TABLE = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const u = (~i) & 0xff;
  const sign = u & 0x80;
  const exp = (u >> 4) & 0x07;
  const mant = u & 0x0f;
  let t = ((mant << 3) + MU_BIAS) << exp;
  t -= MU_BIAS;
  MU_DECODE_TABLE[i] = (sign ? -t : t) / 32768;
}

// Box-filter downsample mono PCM from `inRate` (e.g. 48000 / 44100 Hz) to
// VOICE_SAMPLE_RATE (16000 Hz) and encode to mu-law bytes.
export function encodeVoiceFrame(samples, inRate) {
  if (!samples || !samples.length || !inRate) return null;
  const ratio = inRate / VOICE_SAMPLE_RATE;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Uint8Array(2 + outLen);
  out[0] = VOICE_MAGIC;
  out[1] = 0;
  if (ratio <= 1.01) {
    for (let i = 0; i < outLen; i++) out[2 + i] = encodeMuLawSample(samples[i]);
  } else {
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += samples[j];
      out[2 + i] = encodeMuLawSample(sum / (end - start));
    }
  }
  return out;
}

export function packVoiceEnd() {
  return new Uint8Array([VOICE_MAGIC, VOICE_FLAG_END]);
}

// Server wraps a validated client frame with the sender's player id.
export function wrapServerVoice(clientBytes, pid) {
  if (!clientBytes || clientBytes.byteLength < 2 || clientBytes.byteLength > VOICE_MAX_BYTES) return null;
  if (clientBytes[0] !== VOICE_MAGIC) return null;
  const out = new Uint8Array(clientBytes.byteLength + 2);
  out[0] = VOICE_MAGIC;
  out[1] = clientBytes[1];
  out[2] = pid & 0xff;
  out[3] = (pid >> 8) & 0xff;
  out.set(clientBytes.subarray(2), 4);
  return out;
}

// Client unpacks a server-relayed binary voice frame.
export function unpackServerVoice(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.byteLength < 4 || bytes[0] !== VOICE_MAGIC) return null;
  const flags = bytes[1];
  const pid = bytes[2] | (bytes[3] << 8);
  const payload = bytes.subarray(4);
  return { pid, flags, payload };
}

// Decode mu-law bytes into mono Float32 PCM and return { samples, level }.
export function decodeVoicePayload(payload) {
  const n = payload.length;
  const samples = new Float32Array(n);
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = MU_DECODE_TABLE[payload[i]];
    samples[i] = v;
    sumSq += v * v;
  }
  const rms = n ? Math.sqrt(sumSq / n) : 0;
  return { samples, level: Math.min(1, rms * 4.5) };
}
