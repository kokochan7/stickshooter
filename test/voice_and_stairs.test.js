import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game, emptyCmd } from '../src/sim/game.js';
import { MAPS } from '../src/maps/index.js';
import { DEFAULT_BINDS, BIND_LABELS } from '../src/client/input.js';
import {
  VOICE_MAGIC, VOICE_FLAG_END, VOICE_MAX_BYTES,
  encodeMuLawSample, MU_DECODE_TABLE, encodeVoiceFrame, packVoiceEnd,
  wrapServerVoice, unpackServerVoice, decodeVoicePayload,
} from '../src/net/voiceCodec.js';

function lerp(a, b, t) { return a + (b - a) * t; }

function sampleCamY(p, alpha) {
  const step = lerp(p.prevStepOffset ?? p.stepOffset, p.stepOffset, alpha);
  return lerp(p.prevPos[1], p.pos[1], alpha) - step;
}

test('walking up and down stairs glides smoothly with no vertical camera dips or spikes', () => {
  const g = new Game(MAPS.yard, { mode: 'ffa' });
  const p = g.addPlayer({ name: 'StairTester' });
  g.spawn(p);
  p.frozenUntil = 0;

  // Yard stairs (after 1.3x map stretch): x in [-24.7, -20.15], z in [2.6, 6.5], climbs west (-x).
  // Place player just east of the stairs facing -x (yaw = Math.PI / 2).
  p.pos = [-19.5, 0, 4.55];
  p.prevPos = [-19.5, 0, 4.55];
  p.vel = [0, 0, 0];
  p.onGround = true;
  p.stepOffset = 0;
  p.prevStepOffset = 0;

  const walkWest = { ...emptyCmd(), fwd: 1, yaw: Math.PI / 2, pitch: 0 };
  let prevCamY = sampleCamY(p, 0);
  let worstUpDip = 0;
  let maxUpJump = 0;

  for (let i = 0; i < 160; i++) {
    g.tick(new Map([[p.id, walkWest]]));
    for (const alpha of [0, 0.25, 0.5, 0.75, 1]) {
      const y = sampleCamY(p, alpha);
      const dy = y - prevCamY;
      if (dy < worstUpDip) worstUpDip = dy;
      if (Math.abs(dy) > maxUpJump) maxUpJump = Math.abs(dy);
      prevCamY = y;
    }
  }
  // Confirm we actually climbed onto the platform (~2.4 m high).
  assert.ok(p.pos[1] > 2.0, `expected player to climb stairs, got y=${p.pos[1]}`);
  assert.ok(worstUpDip > -0.005, `camera dipped while climbing stairs: ${worstUpDip}`);
  assert.ok(maxUpJump < 0.06, `camera jumped too abruptly climbing stairs: ${maxUpJump}`);

  // Now walk back DOWN the same stairs (+x, yaw = -Math.PI / 2).
  const walkEast = { ...emptyCmd(), fwd: 1, yaw: -Math.PI / 2, pitch: 0 };
  prevCamY = sampleCamY(p, 1);
  let worstDownSpike = 0;
  let maxDownJump = 0;

  for (let i = 0; i < 220; i++) {
    g.tick(new Map([[p.id, walkEast]]));
    for (const alpha of [0, 0.25, 0.5, 0.75, 1]) {
      const y = sampleCamY(p, alpha);
      const dy = y - prevCamY;
      if (dy > worstDownSpike) worstDownSpike = dy;
      if (Math.abs(dy) > maxDownJump) maxDownJump = Math.abs(dy);
      prevCamY = y;
    }
  }
  // Confirm we walked back down to ground level (y ~ 0).
  assert.ok(p.pos[1] < 0.1, `expected player to descend stairs, got y=${p.pos[1]}`);
  assert.ok(worstDownSpike < 0.005, `camera spiked upward while descending stairs: ${worstDownSpike}`);
  assert.ok(maxDownJump < 0.06, `camera jumped too abruptly descending stairs: ${maxDownJump}`);
});

test('mid-air crouch-jump and uncrouch keep camera eye height continuous without snapping', async () => {
  const { STAND_EYE, DUCK_EYE } = await import('../src/sim/constants.js');
  const g = new Game(MAPS.yard, { mode: 'ffa' });
  const p = g.addPlayer({ name: 'DuckJumper' });
  g.spawn(p);
  p.frozenUntil = 0;
  p.pos = [-19.5, 0, 4.55];
  p.prevPos = [-19.5, 0, 4.55];
  p.vel = [0, 0, 0];
  p.onGround = true;

  const eyeY = (alpha) => {
    const duck = lerp(p.prevDuck, p.duckAmount, alpha);
    const eye = STAND_EYE + (DUCK_EYE - STAND_EYE) * duck;
    return sampleCamY(p, alpha) + eye;
  };

  // Jump up and let player rise cleanly into the air.
  g.tick(new Map([[p.id, { ...emptyCmd(), jump: true }]]));
  for (let i = 0; i < 15; i++) g.tick(new Map([[p.id, emptyCmd()]]));
  assert.equal(p.onGround, false);

  const beforeDuck = eyeY(1);
  // Press duck in mid-air (crouch-jump leg tuck).
  g.tick(new Map([[p.id, { ...emptyCmd(), duck: true }]]));
  assert.equal(p.ducked, true);
  assert.ok(Math.abs(eyeY(0) - beforeDuck) < 0.05, `mid-air duck popped camera: ${eyeY(0) - beforeDuck}`);

  for (let i = 0; i < 6; i++) g.tick(new Map([[p.id, { ...emptyCmd(), duck: true }]]));
  const beforeUnduck = eyeY(1);
  // Release duck in mid-air.
  g.tick(new Map([[p.id, emptyCmd()]]));
  assert.equal(p.ducked, false);
  assert.ok(Math.abs(eyeY(0) - beforeUnduck) < 0.05, `mid-air uncrouch popped camera: ${eyeY(0) - beforeUnduck}`);
});

test('voice chat default keybind is K and exposed in controls', () => {
  assert.equal(DEFAULT_BINDS.voice, 'KeyK');
  assert.ok(typeof BIND_LABELS.voice === 'string' && BIND_LABELS.voice.length > 0);
});

test('G.711 mu-law codec and binary voice packet framing round-trip accurately', () => {
  for (const v of [0, 0.015, -0.015, 0.25, -0.25, 0.75, -0.75]) {
    const enc = encodeMuLawSample(v);
    const dec = MU_DECODE_TABLE[enc];
    assert.ok(Math.abs(dec - v) < 0.035, `mu-law error too large for ${v}: got ${dec}`);
  }

  // Generate 48 kHz 440 Hz sine wave (2048 samples ~ 42.6 ms).
  const raw = new Float32Array(2048);
  for (let i = 0; i < raw.length; i++) raw[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
  const clientPkt = encodeVoiceFrame(raw, 48000);
  assert.equal(clientPkt[0], VOICE_MAGIC);
  assert.equal(clientPkt[1], 0);
  assert.equal(clientPkt.length, 2 + Math.floor(2048 / 3));

  const serverPkt = wrapServerVoice(clientPkt, 317);
  assert.ok(serverPkt);
  const unpacked = unpackServerVoice(serverPkt);
  assert.equal(unpacked.pid, 317);
  assert.equal(unpacked.flags, 0);
  assert.equal(unpacked.payload.length, clientPkt.length - 2);

  const { samples, level } = decodeVoicePayload(unpacked.payload);
  assert.equal(samples.length, unpacked.payload.length);
  assert.ok(level > 0.5, `expected audible RMS level, got ${level}`);

  // End-of-talk packet.
  const endSrv = wrapServerVoice(packVoiceEnd(), 42);
  const endUnpacked = unpackServerVoice(endSrv);
  assert.equal(endUnpacked.pid, 42);
  assert.equal(endUnpacked.flags, VOICE_FLAG_END);
  assert.equal(endUnpacked.payload.length, 0);

  // Reject invalid magic or oversized frames.
  assert.equal(wrapServerVoice(new Uint8Array([0x00, 0]), 1), null);
  assert.equal(wrapServerVoice(new Uint8Array(VOICE_MAX_BYTES + 10).fill(VOICE_MAGIC), 1), null);
});
