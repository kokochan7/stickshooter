// Push-to-talk (K) voice chat capture & playback built on Web Audio.
// Captures mic only on first talk press, downsamples to 16 kHz mu-law (~16 KB/s
// while talking, 0 B/s idle), and schedules incoming speakers with a small
// jitter buffer for low-latency glitch-free playback.
import {
  VOICE_SAMPLE_RATE, VOICE_FLAG_END,
  encodeVoiceFrame, packVoiceEnd, unpackServerVoice, decodeVoicePayload,
} from '../net/voiceCodec.js';

const SPEAKER_HOLD_MS = 320;

export class VoiceChat {
  constructor(audio, { onSend, onState } = {}) {
    this.audio = audio;
    this.onSend = onSend;
    this.onState = onState;
    this.volume = 1;
    this.gain = null;
    this.stream = null;
    this.source = null;
    this.proc = null;
    this.sink = null;
    this.initPromise = null;
    this.wantTalk = false;
    this.talking = false;
    this.micState = 'idle'; // 'idle' | 'requesting' | 'talking' | 'denied'
    this.deniedUntil = 0;
    this.localLevel = 0;
    this.speakers = new Map(); // pid -> { nextAt, lastAt, level }
  }

  ensureGain() {
    this.audio.unlock();
    const ctx = this.audio.ctx;
    if (!ctx) return null;
    if (!this.gain) {
      this.gain = ctx.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(ctx.destination);
    }
    return this.gain;
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, Number(v) || 0));
    if (this.gain) this.gain.gain.value = this.volume;
  }

  setTrackEnabled(on) {
    if (!this.stream) return;
    for (const t of this.stream.getAudioTracks()) t.enabled = on;
  }

  async initMic() {
    if (this.stream) return true;
    if (this.initPromise) return this.initPromise;
    if (!navigator.mediaDevices?.getUserMedia) {
      this.markDenied();
      return false;
    }
    this.micState = 'requesting';
    this.onState?.();
    this.initPromise = (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
          },
        });
        this.audio.unlock();
        const ctx = this.audio.ctx;
        if (!ctx) {
          for (const t of stream.getTracks()) t.stop();
          this.markDenied();
          return false;
        }
        this.stream = stream;
        this.source = ctx.createMediaStreamSource(stream);
        // 2048 samples (~42 ms at 48 kHz) keeps latency low and avoids choppy micro-packets.
        this.proc = ctx.createScriptProcessor(2048, 1, 1);
        this.sink = ctx.createGain();
        this.sink.gain.value = 0; // never play the user's own mic back to them
        this.proc.onaudioprocess = (e) => {
          if (!this.talking) return;
          const input = e.inputBuffer.getChannelData(0);
          let sumSq = 0;
          for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
          this.localLevel = Math.min(1, Math.sqrt(sumSq / input.length) * 5);
          const pkt = encodeVoiceFrame(input, ctx.sampleRate);
          if (pkt) this.onSend?.(pkt);
        };
        this.source.connect(this.proc);
        this.proc.connect(this.sink);
        this.sink.connect(ctx.destination);
        this.setTrackEnabled(this.wantTalk);
        return true;
      } catch {
        this.markDenied();
        return false;
      } finally {
        this.initPromise = null;
      }
    })();
    return this.initPromise;
  }

  markDenied() {
    this.wantTalk = false;
    this.talking = false;
    this.localLevel = 0;
    this.micState = 'denied';
    this.deniedUntil = performance.now() + 3000;
    this.onState?.();
  }

  async setTalking(on) {
    if (on) {
      if (this.wantTalk) return;
      this.wantTalk = true;
      this.audio.unlock();
      if (!this.stream) {
        const ok = await this.initMic();
        if (!ok || !this.wantTalk) {
          if (ok) {
            this.setTrackEnabled(false);
            this.micState = 'idle';
            this.onState?.();
          }
          return;
        }
      }
      this.setTrackEnabled(true);
      this.talking = true;
      this.micState = 'talking';
      this.onState?.();
    } else {
      this.wantTalk = false;
      const wasTalking = this.talking;
      this.talking = false;
      this.localLevel = 0;
      this.setTrackEnabled(false);
      if (this.micState !== 'denied' || performance.now() >= this.deniedUntil) {
        this.micState = 'idle';
      }
      if (wasTalking) this.onSend?.(packVoiceEnd());
      this.onState?.();
    }
  }

  receive(buf) {
    const pkt = unpackServerVoice(buf);
    if (!pkt) return;
    if ((pkt.flags & VOICE_FLAG_END) || !pkt.payload.length) {
      if (this.speakers.delete(pkt.pid)) this.onState?.();
      return;
    }
    const nowMs = performance.now();
    const { samples, level } = decodeVoicePayload(pkt.payload);
    let sp = this.speakers.get(pkt.pid);
    if (!sp) {
      sp = { nextAt: 0, lastAt: nowMs, level };
      this.speakers.set(pkt.pid, sp);
    } else {
      sp.lastAt = nowMs;
      sp.level = level;
    }

    const gain = this.ensureGain();
    const ctx = this.audio.ctx;
    if (gain && ctx && ctx.state === 'running' && this.volume > 0) {
      const ab = ctx.createBuffer(1, samples.length, VOICE_SAMPLE_RATE);
      ab.getChannelData(0).set(samples);
      const src = ctx.createBufferSource();
      src.buffer = ab;
      src.connect(gain);
      const now = ctx.currentTime;
      if (!sp.nextAt || sp.nextAt < now + 0.005 || sp.nextAt > now + 0.35) {
        sp.nextAt = now + 0.055; // small jitter buffer (~55 ms)
      }
      src.start(sp.nextAt);
      sp.nextAt += ab.duration;
    }
    this.onState?.();
  }

  clearSpeakers() {
    if (this.speakers.size) {
      this.speakers.clear();
      this.onState?.();
    }
  }

  // Snapshot of active voice indicators for the HUD (prunes stale speakers).
  hudState() {
    const now = performance.now();
    if (this.micState === 'denied' && now >= this.deniedUntil) this.micState = 'idle';
    const others = [];
    for (const [pid, sp] of this.speakers) {
      if (now - sp.lastAt > SPEAKER_HOLD_MS) this.speakers.delete(pid);
      else others.push({ pid, level: sp.level });
    }
    return { self: { state: this.micState, level: this.localLevel }, others };
  }
}
