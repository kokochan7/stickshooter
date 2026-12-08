// Game sound. Most effects are recorded samples from Kenny's sound pack
// (public/audio/sfx/, mp3 at 22 kHz mono, about 1 MB in all), listed in
// SAMPLES below and fetched once audio is unlocked. Every effect also has a
// synthesized version, built instantly at startup, which plays until its
// sample arrives (or for good if the fetch fails) and covers the sounds the
// pack has no file for (explosion, keypad, UI blips, zoom). The menu song is
// in music.js and the announcer voice lines in public/audio/announcer/.

const SR = 44100;

function rnd() { return Math.random() * 2 - 1; }

// ---------- Small DSP kit (all offline, on Float32Arrays) ----------

// RBJ biquad, applied in place. type: 'lp' | 'hp' | 'bp' | 'peak'.
function biquad(d, type, freq, q = 0.707, gainDb = 0) {
  const w = (2 * Math.PI * Math.min(freq, SR * 0.45)) / SR;
  const cs = Math.cos(w), sn = Math.sin(w), alpha = sn / (2 * q);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'lp') { b0 = (1 - cs) / 2; b1 = 1 - cs; b2 = b0; a0 = 1 + alpha; a1 = -2 * cs; a2 = 1 - alpha; }
  else if (type === 'hp') { b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = b0; a0 = 1 + alpha; a1 = -2 * cs; a2 = 1 - alpha; }
  else if (type === 'bp') { b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cs; a2 = 1 - alpha; }
  else { const A = 10 ** (gainDb / 40); b0 = 1 + alpha * A; b1 = -2 * cs; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cs; a2 = 1 - alpha / A; }
  b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < d.length; i++) {
    const x = d[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    d[i] = y;
  }
  return d;
}

function noise(n) {
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) d[i] = rnd();
  return d;
}

// Multiply by an envelope: attack (s), then exponential decay (s), from t0.
function env(d, decay, attack = 0.0005, t0 = 0) {
  for (let i = 0; i < d.length; i++) {
    const t = i / SR - t0;
    d[i] *= t < 0 ? 0 : Math.min(1, t / attack) * Math.exp(-t / decay);
  }
  return d;
}

function mixInto(out, src, gain = 1, offset = 0) {
  const o = Math.floor(offset * SR);
  for (let i = 0; i < src.length && i + o < out.length; i++) if (i + o >= 0) out[i + o] += src[i] * gain;
  return out;
}

// Soft clip: the gritty, slightly overdriven edge of old game samples.
function drive(d, amount) {
  const k = Math.tanh(amount);
  for (let i = 0; i < d.length; i++) d[i] = Math.tanh(d[i] * amount) / k;
  return d;
}

// Sample-and-hold every `step` samples: GoldSrc-style 22 kHz grit.
function lofi(d, step = 2) {
  for (let i = 0; i < d.length; i += step) for (let j = 1; j < step && i + j < d.length; j++) d[i + j] = d[i];
  return biquad(d, 'lp', SR / step * 0.42, 0.6);
}

// Short room: a few discrete slap-back reflections, darker each time.
function room(d, taps) {
  const dry = Float32Array.from(d);
  for (const [delay, gain, cut] of taps) {
    const wet = biquad(Float32Array.from(dry), 'lp', cut, 0.6);
    mixInto(d, wet, gain, delay);
  }
  return d;
}

// Pitch-dropping sine (the low "boom" under a shot or a thud).
function sweep(n, f0, f1, fall, decay, attack = 0.0005) {
  const d = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    ph += (2 * Math.PI * (f1 + (f0 - f1) * Math.exp(-t / fall))) / SR;
    d[i] = Math.sin(ph);
  }
  return env(d, decay, attack);
}

// Struck metal: a handful of inharmonic decaying partials plus a noise tick.
function metal(n, modes, decay, tick = 0.6, t0 = 0) {
  const d = new Float32Array(n);
  const o = Math.floor(t0 * SR);
  for (const [f, a, dk = 1] of modes) {
    const ph = Math.random() * 6.28;
    for (let i = o; i < n; i++) {
      const t = (i - o) / SR;
      d[i] += Math.sin(2 * Math.PI * f * t + ph) * a * Math.exp(-t / (decay * dk));
    }
  }
  const tk = env(biquad(noise(Math.min(n, Math.floor(SR * 0.02))), 'hp', 2500), 0.003);
  mixInto(d, tk, tick, t0);
  return d;
}

function toBuffer(ctx, d, peakTo = 0.9) {
  let peak = 0;
  for (let i = 0; i < d.length; i++) peak = Math.max(peak, Math.abs(d[i]));
  // Trim silence off the end.
  let n = d.length;
  while (n > 1 && Math.abs(d[n - 1]) < peak * 0.002) n--;
  const buf = ctx.createBuffer(1, n, SR);
  const out = buf.getChannelData(0);
  const k = peak > 0 ? peakTo / peak : 0;
  // 3 ms fade at the end so trimmed buffers never click.
  const fade = Math.min(n, Math.floor(SR * 0.003));
  for (let i = 0; i < n; i++) out[i] = d[i] * k * (i > n - fade ? (n - i) / fade : 1);
  return buf;
}

// ---------- Guns ----------

// Per-weapon recipe. All times in seconds, frequencies in Hz.
//   crack: bright supersonic snap (band-passed noise at crackHz)
//   body: the mid "bark" of the report (resonant band at bodyHz, q bodyQ)
//   boom: low pitch-dropping thump (boomHz)
//   drive: saturation, room: slap-back amount, tail: length of the echo
//   mech: action clack mixed in (pistols, shotguns, the AWP bolt is separate)
const GUN_SOUNDS = {
  usp:         { crack: 0.55, crackHz: 3200, crackDecay: 0.012, body: 0.9, bodyHz: 900, bodyQ: 1.4, bodyDecay: 0.045, boom: 0.5, boomHz: 150, drive: 2.2, room: 0.35, tail: 0.22, mech: 0.25 },
  deagle:      { crack: 0.9, crackHz: 2600, crackDecay: 0.02, body: 1.0, bodyHz: 520, bodyQ: 1.1, bodyDecay: 0.09, boom: 1.0, boomHz: 85, drive: 3.4, room: 0.6, tail: 0.5, mech: 0.3 },
  uzi:         { crack: 0.5, crackHz: 3800, crackDecay: 0.008, body: 0.8, bodyHz: 1100, bodyQ: 1.6, bodyDecay: 0.03, boom: 0.35, boomHz: 170, drive: 2.6, room: 0.3, tail: 0.16, mech: 0.15 },
  mp5:         { crack: 0.45, crackHz: 3400, crackDecay: 0.009, body: 0.85, bodyHz: 950, bodyQ: 1.5, bodyDecay: 0.035, boom: 0.4, boomHz: 160, drive: 2.4, room: 0.3, tail: 0.18, mech: 0.12 },
  ump45:       { crack: 0.45, crackHz: 3000, crackDecay: 0.011, body: 0.9, bodyHz: 720, bodyQ: 1.3, bodyDecay: 0.045, boom: 0.55, boomHz: 125, drive: 2.6, room: 0.35, tail: 0.22, mech: 0.12 },
  p90:         { crack: 0.6, crackHz: 4200, crackDecay: 0.008, body: 0.75, bodyHz: 1250, bodyQ: 1.7, bodyDecay: 0.03, boom: 0.35, boomHz: 175, drive: 2.4, room: 0.28, tail: 0.15, mech: 0.1 },
  shotgun:     { crack: 0.8, crackHz: 2200, crackDecay: 0.025, body: 1.0, bodyHz: 380, bodyQ: 0.9, bodyDecay: 0.14, boom: 1.0, boomHz: 68, drive: 3.6, room: 0.7, tail: 0.6, mech: 0 },
  autoshotgun: { crack: 0.8, crackHz: 2400, crackDecay: 0.022, body: 1.0, bodyHz: 420, bodyQ: 0.9, bodyDecay: 0.11, boom: 0.95, boomHz: 74, drive: 3.4, room: 0.6, tail: 0.5, mech: 0.2 },
  famas:       { crack: 0.75, crackHz: 3600, crackDecay: 0.012, body: 0.9, bodyHz: 760, bodyQ: 1.3, bodyDecay: 0.05, boom: 0.6, boomHz: 115, drive: 2.8, room: 0.4, tail: 0.28, mech: 0.08 },
  ak47:        { crack: 0.9, crackHz: 2800, crackDecay: 0.016, body: 1.0, bodyHz: 560, bodyQ: 1.1, bodyDecay: 0.07, boom: 0.9, boomHz: 88, drive: 3.6, room: 0.5, tail: 0.38, mech: 0.08 },
  m4a1:        { crack: 0.8, crackHz: 3300, crackDecay: 0.013, body: 0.95, bodyHz: 680, bodyQ: 1.25, bodyDecay: 0.055, boom: 0.7, boomHz: 105, drive: 3.0, room: 0.45, tail: 0.32, mech: 0.08 },
  awp:         { crack: 1.0, crackHz: 2400, crackDecay: 0.035, body: 1.0, bodyHz: 420, bodyQ: 0.9, bodyDecay: 0.16, boom: 1.0, boomHz: 52, drive: 4.0, room: 0.85, tail: 0.95, mech: 0 },
  minigun:     { crack: 0.45, crackHz: 3400, crackDecay: 0.008, body: 0.85, bodyHz: 820, bodyQ: 1.4, bodyDecay: 0.03, boom: 0.5, boomHz: 120, drive: 3.0, room: 0.25, tail: 0.14, mech: 0 },
};
// The rest borrow the nearest gun's recipe (only heard if a sample fails to load).
Object.assign(GUN_SOUNDS, {
  glock18: GUN_SOUNDS.usp, p228: GUN_SOUNDS.usp, fiveseven: GUN_SOUNDS.usp, elites: GUN_SOUNDS.usp,
  mac10: GUN_SOUNDS.uzi, tmp: { ...GUN_SOUNDS.mp5, crack: 0.15, boom: 0.15, drive: 1.4, room: 0.15, tail: 0.08 },
  galil: GUN_SOUNDS.ak47, sg552: GUN_SOUNDS.m4a1, aug: GUN_SOUNDS.m4a1,
  scout: { ...GUN_SOUNDS.awp, boomHz: 70, tail: 0.7 }, g3sg1: GUN_SOUNDS.ak47, sg550: GUN_SOUNDS.m4a1, m249: GUN_SOUNDS.minigun,
});

function gunshot(r) {
  const n = Math.floor(SR * (0.12 + r.tail * 1.4));
  const out = new Float32Array(n);
  // 1. Muzzle transient: a 1 ms broadband click that makes it hit hard.
  mixInto(out, env(noise(Math.floor(SR * 0.004)), 0.0008, 0.0001), 1.2);
  // 2. Crack.
  mixInto(out, env(biquad(biquad(noise(Math.floor(SR * 0.08)), 'bp', r.crackHz, 0.9), 'hp', 1200), r.crackDecay, 0.0002), r.crack * 2.2);
  // 3. Body: resonant mid band, the part that gives each gun its voice.
  const body = env(biquad(noise(Math.floor(SR * 0.4)), 'bp', r.bodyHz, r.bodyQ), r.bodyDecay, 0.0006);
  mixInto(out, biquad(body, 'peak', r.bodyHz * 0.5, 1, 4), r.body * 3.2);
  // 4. Boom.
  mixInto(out, sweep(Math.floor(SR * 0.3), r.boomHz * 3, r.boomHz, 0.01, 0.05 + r.boom * 0.04), r.boom * 0.9);
  // 5. Mechanical clack of the action, just after the shot.
  if (r.mech) mixInto(out, metal(Math.floor(SR * 0.06), [[1900, 1], [3150, 0.7], [4700, 0.4]], 0.01, 0.5), r.mech, 0.012);
  drive(out, r.drive);
  // 6. Room: slap-back echoes plus a dark decaying tail.
  room(out, [[0.021, 0.35 * r.room, 4000], [0.047, 0.25 * r.room, 2600], [0.083, 0.18 * r.room, 1800], [0.131, 0.12 * r.room, 1200]]);
  const tail = env(biquad(noise(n), 'lp', 900, 0.7), r.tail * 0.45, 0.02, 0.015);
  mixInto(out, tail, 0.22 * r.room);
  return lofi(out, 2);
}

// ---------- Reload, handling and impacts ----------

// Magazine out: a release click then a sliding metallic clack.
function magOut() {
  const n = Math.floor(SR * 0.22);
  const d = metal(n, [[2300, 0.6], [3700, 0.4]], 0.008, 0.6);
  mixInto(d, env(biquad(noise(Math.floor(SR * 0.08)), 'bp', 1800, 1.5), 0.025, 0.01), 0.35, 0.02);
  mixInto(d, metal(n, [[1150, 1], [2050, 0.8], [3300, 0.5], [5200, 0.25]], 0.03, 0.8), 1, 0.07);
  return lofi(drive(d, 1.6));
}

// Magazine in: slide, then two firm clacks as it seats.
function magIn() {
  const n = Math.floor(SR * 0.25);
  const d = new Float32Array(n);
  mixInto(d, env(biquad(noise(Math.floor(SR * 0.06)), 'bp', 2200, 1.2), 0.02, 0.012), 0.3);
  mixInto(d, metal(n, [[900, 1], [1650, 0.8], [2800, 0.6], [4400, 0.3]], 0.025, 1), 1, 0.04);
  mixInto(d, sweep(Math.floor(SR * 0.08), 260, 130, 0.01, 0.02), 0.6, 0.04);
  mixInto(d, metal(n, [[1300, 0.8], [2400, 0.6], [3900, 0.4]], 0.02, 0.9), 0.85, 0.105);
  return lofi(drive(d, 1.8));
}

// Bolt / slide: pulled back with a scrape, then slammed forward.
function bolt() {
  const n = Math.floor(SR * 0.32);
  const d = new Float32Array(n);
  mixInto(d, metal(n, [[1700, 0.7], [2900, 0.5]], 0.01, 0.7), 0.7);
  const scrape = biquad(noise(Math.floor(SR * 0.1)), 'bp', 3000, 2);
  for (let i = 0; i < scrape.length; i++) scrape[i] *= Math.sin((i / scrape.length) * Math.PI);
  mixInto(d, scrape, 0.3, 0.01);
  mixInto(d, metal(n, [[820, 1], [1500, 0.9], [2600, 0.6], [4100, 0.35]], 0.03, 1), 1.1, 0.15);
  mixInto(d, sweep(Math.floor(SR * 0.08), 220, 110, 0.01, 0.025), 0.5, 0.15);
  return lofi(drive(d, 2));
}

// Shotgun shell pushed into the tube.
function shellLoad() {
  const n = Math.floor(SR * 0.12);
  const d = metal(n, [[1450, 1], [2600, 0.6], [3800, 0.3]], 0.018, 0.8);
  mixInto(d, sweep(Math.floor(SR * 0.06), 300, 160, 0.008, 0.015), 0.6);
  return lofi(drive(d, 1.8));
}

// Pulling out a gun: a grab rustle and a light clack.
function deploy() {
  const n = Math.floor(SR * 0.2);
  const d = env(biquad(noise(n), 'bp', 1400, 0.8), 0.04, 0.02);
  mixInto(d, metal(n, [[1600, 0.8], [2700, 0.5], [4200, 0.3]], 0.015, 0.6), 0.9, 0.06);
  return lofi(drive(d, 1.5));
}

function dryFire() {
  const n = Math.floor(SR * 0.08);
  return lofi(drive(metal(n, [[2600, 1], [4100, 0.6], [6100, 0.3]], 0.006, 1), 2));
}

function zoomClick() {
  const n = Math.floor(SR * 0.08);
  const d = metal(n, [[3400, 0.6], [5200, 0.4]], 0.004, 0.8);
  mixInto(d, env(biquad(noise(n), 'hp', 4000), 0.012, 0.004), 0.3, 0.01);
  return lofi(d);
}

// CS 1.6 silenced M4A1 shot: tight muted pneumatic "thwip-pffft" + soft bolt cycle.
function m4a1SilencedShot() {
  const n = Math.floor(SR * 0.16);
  const out = new Float32Array(n);
  // Muted high-pressure air puff through the baffles.
  mixInto(out, env(biquad(noise(Math.floor(SR * 0.045)), 'bp', 2400, 1.3), 0.012, 0.0004), 1.4);
  mixInto(out, env(biquad(noise(Math.floor(SR * 0.07)), 'bp', 1100, 1.5), 0.022, 0.0008), 1.15);
  // Subtle muffled low thump (much weaker and tighter than unsilenced).
  mixInto(out, sweep(Math.floor(SR * 0.06), 190, 92, 0.008, 0.022), 0.42);
  // Crisp AR bolt cycle clack right behind the muffled report.
  mixInto(out, metal(Math.floor(SR * 0.045), [[2200, 0.9], [3600, 0.55], [5100, 0.3]], 0.008, 0.65), 0.28, 0.011);
  drive(out, 1.45);
  room(out, [[0.018, 0.1, 1800], [0.041, 0.06, 1200]]);
  return lofi(out, 2);
}

// One quarter-turn of screwing/unscrewing the suppressor onto the barrel threads.
function silencerTurn(pitch = 1) {
  const n = Math.floor(SR * 0.17);
  const d = new Float32Array(n);
  const scrape = biquad(noise(Math.floor(SR * 0.12)), 'bp', 2600 * pitch, 2.6);
  for (let i = 0; i < scrape.length; i++) scrape[i] *= Math.sin((i / scrape.length) * Math.PI);
  mixInto(d, scrape, 0.45, 0.01);
  mixInto(d, metal(n, [[1850 * pitch, 0.7], [3100 * pitch, 0.45], [4600 * pitch, 0.25]], 0.014, 0.6), 0.55, 0.02);
  return lofi(drive(d, 1.5));
}

// Final metallic lock click (or pull-off release) when the suppressor seats/detaches.
function silencerClick(on = true) {
  const n = Math.floor(SR * 0.14);
  const modes = on ? [[1350, 0.9], [2500, 0.7], [4200, 0.4]] : [[1650, 0.8], [2950, 0.55], [4800, 0.3]];
  const d = metal(n, modes, 0.016, 0.85);
  mixInto(d, sweep(Math.floor(SR * 0.05), on ? 260 : 340, on ? 120 : 180, 0.008, 0.018), 0.55, 0.005);
  return lofi(drive(d, 1.7));
}

// Bullet hitting a player: a wet slap (body) or a sharp metallic dink (helmet).
function fleshHit(bright = 1) {
  const n = Math.floor(SR * 0.2);
  const d = env(biquad(noise(n), 'lp', 1800 * bright, 0.9), 0.03, 0.001);
  mixInto(d, sweep(n, 320, 90, 0.012, 0.04), 1.1);
  mixInto(d, env(biquad(noise(Math.floor(SR * 0.03)), 'bp', 2600, 1), 0.006), 0.5);
  return lofi(drive(d, 2.6));
}

function helmetHit() {
  const n = Math.floor(SR * 0.3);
  const d = metal(n, [[2350, 1], [3720, 0.7, 0.7], [5600, 0.5, 0.5], [7900, 0.25, 0.4]], 0.07, 1);
  return lofi(drive(d, 1.8));
}

// Bullet hitting the world: a short ricochet "pt-ziing" and a debris crack.
function ricochet(pitch) {
  const n = Math.floor(SR * 0.32);
  const d = env(biquad(noise(Math.floor(SR * 0.05)), 'bp', 2400, 0.8), 0.008, 0.0003);
  // The whine: a falling, slightly wobbly tone.
  const w = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const f = pitch * (1 - 0.35 * t / 0.3) * (1 + 0.01 * Math.sin(t * 90));
    ph += (2 * Math.PI * f) / SR;
    w[i] = Math.sin(ph) * Math.min(1, t / 0.01) * Math.exp(-t / 0.08);
  }
  mixInto(d, w, 0.35, 0.006);
  return lofi(d);
}

function impactHard() {
  const n = Math.floor(SR * 0.12);
  const d = env(biquad(noise(n), 'bp', 1900, 0.7), 0.015, 0.0003);
  mixInto(d, sweep(n, 400, 150, 0.006, 0.015), 0.5);
  return lofi(drive(d, 2.4));
}

// ---------- Footsteps and movement ----------

// Concrete step: a crisp gritty heel tick, a soft body, and the toe a moment
// later. Four variants like CS's pl_step1-4.
function footstep(v) {
  const n = Math.floor(SR * 0.18);
  const d = new Float32Array(n);
  const grit = (len, hz, q, dk) => env(biquad(biquad(noise(Math.floor(SR * len)), 'bp', hz, q), 'hp', 600), dk, 0.0008);
  mixInto(d, grit(0.06, 1700 + v * 180, 0.9, 0.012), 1);
  mixInto(d, sweep(Math.floor(SR * 0.08), 260 + v * 15, 110 + v * 6, 0.01, 0.018), 0.55);
  mixInto(d, grit(0.05, 2600 + v * 220, 1.1, 0.008), 0.55, 0.028 + v * 0.004);
  return lofi(drive(d, 1.8));
}

// Wading: a wet slosh instead of a heel tick.
function splash(v) {
  const n = Math.floor(SR * 0.3);
  const d = env(biquad(biquad(noise(n), 'bp', 900 + v * 160, 0.6), 'lp', 3200), 0.07, 0.01);
  mixInto(d, env(biquad(noise(Math.floor(SR * 0.12)), 'hp', 2500), 0.03, 0.004), 0.35, 0.03);
  mixInto(d, sweep(Math.floor(SR * 0.1), 180 + v * 20, 90, 0.02, 0.03), 0.4);
  return lofi(drive(d, 1.4));
}

// Swimming stroke: an arm pulling through the water. A low gurgle that swells
// and fades, a splashy top on the recovery, and a few drips. The pack has no
// swim sounds, so these are synthesized; four variants.
function swimStroke(v) {
  const n = Math.floor(SR * 0.62);
  const d = new Float32Array(n);
  // The pull: low band-passed noise, slow attack and release.
  const pull = biquad(biquad(noise(n), 'bp', 380 + v * 45, 0.8), 'lp', 1400);
  for (let i = 0; i < n; i++) {
    const t = i / n;
    pull[i] *= Math.sin(Math.min(1, t / 0.75) * Math.PI) ** 1.5;
  }
  mixInto(d, pull, 1.1);
  // Water rushing past: a softer, brighter swish.
  mixInto(d, whoosh(0.34, 700 + v * 90, 1900 + v * 120, 0.9), 0.5, 0.06);
  // The hand coming back in: a small slap and spray.
  mixInto(d, env(biquad(biquad(noise(Math.floor(SR * 0.16)), 'bp', 1300 + v * 150, 0.7), 'hp', 500), 0.045, 0.006), 0.75, 0.4);
  // Drips.
  for (let k = 0; k < 3; k++) {
    const f = 1500 + ((v * 7 + k * 13) % 9) * 140;
    mixInto(d, sweep(Math.floor(SR * 0.05), f, f * 1.6, 0.03, 0.012), 0.12, 0.44 + k * 0.05);
  }
  return lofi(drive(d, 1.3));
}

// Falling into water: a heavy plunge.
function plunge() {
  const n = Math.floor(SR * 0.9);
  const d = env(biquad(biquad(noise(n), 'bp', 600, 0.5), 'lp', 2600), 0.18, 0.005);
  mixInto(d, sweep(Math.floor(SR * 0.35), 160, 50, 0.05, 0.12), 0.8);
  mixInto(d, env(biquad(noise(Math.floor(SR * 0.5)), 'hp', 1800), 0.12, 0.02), 0.35, 0.05);
  return lofi(drive(d, 1.6));
}

// Big low boom with a long gritty tail: the bomb going off.
function explosion() {
  const n = Math.floor(SR * 2.4);
  const d = env(biquad(noise(n), 'lp', 900, 0.7), 0.5, 0.004);
  mixInto(d, sweep(Math.floor(SR * 1.2), 90, 28, 0.01, 0.45), 1.6);
  mixInto(d, env(biquad(noise(Math.floor(SR * 0.4)), 'bp', 2400, 0.6), 0.08, 0.001), 0.6);
  return lofi(drive(d, 3.2));
}

// Keypad press while arming the bomb.
function keypad(f) {
  const n = Math.floor(SR * 0.09);
  const d = tone(f, 0.09);
  mixInto(d, metal(n, [[3100, 0.4]], 0.006, 0.6), 0.4);
  return lofi(d);
}

// Wire snip + click when the bomb is defused.
function defused() {
  const n = Math.floor(SR * 0.4);
  const d = new Float32Array(n);
  mixInto(d, metal(n, [[2900, 1], [4700, 0.6]], 0.012, 1), 0.9);
  mixInto(d, tone(660, 0.18), 0.5, 0.12);
  mixInto(d, tone(990, 0.22), 0.5, 0.24);
  return lofi(d);
}

// Landing from a jump: heavier scuff plus a gear rattle.
function land() {
  const n = Math.floor(SR * 0.22);
  const d = env(biquad(noise(n), 'bp', 1200, 0.7), 0.03, 0.001);
  mixInto(d, sweep(n, 200, 70, 0.012, 0.05), 1.1);
  mixInto(d, metal(n, [[2900, 0.4], [4300, 0.3]], 0.012, 0.3), 0.3, 0.02);
  return lofi(drive(d, 2.2));
}

function hurt() {
  const n = Math.floor(SR * 0.25);
  const d = env(biquad(noise(n), 'lp', 1100, 0.8), 0.05, 0.001);
  mixInto(d, sweep(n, 180, 60, 0.02, 0.07), 1.3);
  return lofi(drive(d, 3));
}

// ---------- Knife ----------

// Swish through the air: band-passed noise whose pitch sweeps up and down.
function whoosh(len, f0, f1, q = 2) {
  const n = Math.floor(SR * len);
  const d = noise(n);
  // Time-varying band-pass, done in short blocks.
  const out = new Float32Array(n);
  const block = 256;
  let s1 = 0, s2 = 0;
  for (let b = 0; b < n; b += block) {
    const t = b / n;
    const f = f0 + (f1 - f0) * Math.sin(t * Math.PI);
    // Chamberlin state-variable filter, stable for these ranges.
    const F = 2 * Math.sin((Math.PI * Math.min(f, 9000)) / SR), Q = 1 / q;
    for (let i = b; i < Math.min(n, b + block); i++) {
      const hp = d[i] - s2 - Q * s1;
      s1 += F * hp; s2 += F * s1;
      out[i] = s1 * Math.sin((i / n) * Math.PI) ** 1.6;
    }
  }
  return lofi(out);
}

// Drawing the knife: a bright metal "shing" ringing off the sheath.
function knifeDeploy() {
  const n = Math.floor(SR * 0.45);
  const d = whoosh(0.18, 3000, 7000, 3);
  const out = new Float32Array(n);
  mixInto(out, d, 0.6);
  mixInto(out, metal(n, [[3950, 1], [5480, 0.7, 0.8], [7300, 0.5, 0.6], [9100, 0.3, 0.5]], 0.11, 0.4), 0.8, 0.08);
  return lofi(out);
}

// Blade hitting a wall: a clang with a gritty scrape.
function knifeWall() {
  const n = Math.floor(SR * 0.4);
  const d = metal(n, [[1850, 1], [2950, 0.8, 0.7], [4300, 0.6, 0.5], [6200, 0.35, 0.4]], 0.09, 1);
  mixInto(d, env(biquad(noise(Math.floor(SR * 0.12)), 'bp', 3500, 1.5), 0.04, 0.002), 0.4);
  return lofi(drive(d, 2));
}

// A stab into thin air: a heavy, low push of air with a thin blade hiss on
// top, so a miss sounds clearly different from the stab that lands.
function knifeStabMiss() {
  const n = Math.floor(SR * 0.42);
  const out = new Float32Array(n);
  mixInto(out, whoosh(0.4, 180, 900, 1.2), 1.1);
  mixInto(out, whoosh(0.22, 1800, 4200, 2.5), 0.35, 0.09);
  return lofi(out);
}

// Blade into a body: a meaty stab.
function knifeHit() {
  const n = Math.floor(SR * 0.25);
  const d = env(biquad(noise(n), 'lp', 1400, 1), 0.045, 0.002);
  mixInto(d, sweep(n, 240, 80, 0.015, 0.06), 1);
  mixInto(d, env(biquad(noise(Math.floor(SR * 0.06)), 'bp', 900, 2), 0.02, 0.004), 0.6, 0.01);
  return lofi(drive(d, 3));
}

// ---------- UI ----------

function ding(freq = 1800, decay = 0.12, len = 0.35) {
  const n = Math.floor(SR * len);
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    d[i] = (Math.sin(2 * Math.PI * freq * t) + 0.5 * Math.sin(2 * Math.PI * freq * 2.76 * t) * Math.exp(-t / 0.03) + 0.3 * Math.sin(2 * Math.PI * freq * 5.4 * t)) * Math.exp(-t / decay);
  }
  return d;
}

function blip(f1, f2, len = 0.12) {
  const n = Math.floor(SR * len);
  const d = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    ph += (2 * Math.PI * (f1 + (f2 - f1) * (t / len))) / SR;
    d[i] = Math.sign(Math.sin(ph)) * 0.3 * Math.exp(-t / (len * 0.4));
  }
  return biquad(d, 'lp', 5000);
}

function tone(freq, len) {
  const n = Math.floor(SR * len);
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    d[i] = (Math.sin(2 * Math.PI * freq * t) + 0.25 * Math.sin(4 * Math.PI * freq * t)) * Math.min(1, t / 0.004) * Math.exp(-t / (len * 0.45));
  }
  return d;
}

// The planted bomb's beep: one short, bright electronic chirp (square-ish
// 2.2 kHz, softened by a low-pass) with a hard start and quick fade, so it
// stays crisp even when the beeps come rapid-fire at the end.
function bombBeep() {
  const len = 0.075;
  const n = Math.floor(SR * len);
  const d = new Float32Array(n);
  const f = 2200;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const w = Math.sin(2 * Math.PI * f * t) + 0.3 * Math.sin(6 * Math.PI * f * t) + 0.12 * Math.sin(10 * Math.PI * f * t);
    const env = Math.min(1, t / 0.002) * Math.min(1, (len - t) / 0.012);
    d[i] = w * 0.45 * env;
  }
  return biquad(d, 'lp', 7000);
}

// Every buffer the game plays, by name.
export function buildAll() {
  const b = {};
  for (const [id, r] of Object.entries(GUN_SOUNDS)) b['shot_' + id] = gunshot(r);
  b.dry = dryFire();
  b.dryPistol = b.dry;
  b.dryRifle = b.dry;
  b.magOut = magOut();
  b.magIn = magIn();
  b.bolt = bolt();
  b.shell = shellLoad();
  b.deploy = deploy();
  b.zoom = zoomClick();
  b.hitBody = fleshHit();
  b.hitHead = fleshHit(1.6);
  b.hitHelmet = helmetHit();
  b.hitKevlar = b.hitBody;
  b.ric0 = ricochet(2900);
  b.ric1 = ricochet(3600);
  b.ric2 = ricochet(2300);
  b.impact = impactHard();
  b.ricConcrete = b.impact;
  b.ricMetal = b.ric0;
  b.killConfirm = blip(900, 1500, 0.12);
  b.hurt = hurt();
  b.step = [0, 1, 2, 3].map(footstep);
  for (const k of ['stepDirt', 'stepMetal', 'stepGrate', 'stepTile']) b[k] = b.step;
  b.land = land();
  b.splash = [0, 1, 2, 3].map(splash);
  b.swim = [0, 1, 2, 3].map(swimStroke);
  b.plunge = plunge();
  b.bombBeep = bombBeep();
  b.keypad0 = keypad(1180);
  b.keypad1 = keypad(1320);
  b.keypad2 = keypad(1480);
  b.explode = explosion();
  b.heExplode = b.explode;
  b.heBounce = knifeWall();
  b.pinpull = magOut();
  b.throw = whoosh(0.25, 500, 1800, 1.4);
  b.defused = defused();
  b.rescue = blip(800, 1600, 0.25);
  b.alert = blip(500, 900, 0.35);
  b.buy = blip(700, 1100, 0.1);
  b.knifeSlash = whoosh(0.22, 700, 2600);
  b.knifeStab = whoosh(0.3, 400, 1500, 1.6);
  b.knifeStabMiss = knifeStabMiss();
  b.knifeDeploy = knifeDeploy();
  b.knifeHit = knifeHit();
  b.knifeWall = knifeWall();
  b.beep = tone(880, 0.14);
  b.go = tone(1320, 0.3);
  b.win = blip(600, 1400, 0.45);
  b.shot_m4a1_sil = [0, 1].map(() => m4a1SilencedShot());
  b.silencerTurn = [0.95, 1.0, 1.06].map((p) => silencerTurn(p));
  b.silencerLock = silencerClick(true);
  b.silencerUnlock = silencerClick(false);
  return b;
}

// Arena treatment for the announcer: input -> dry + reverb + echo -> out.
// The reverb is a convolver with a generated 2.4 s stereo impulse (decaying
// noise, darker as it fades); the echo is a 0.32 s feedback delay, low-passed
// so each repeat is softer and duller, panned a little apart for width.
export function arenaVoice(ctx, input, out) {
  const dry = ctx.createGain();
  dry.gain.value = 0.85;
  input.connect(dry).connect(out);

  const len = Math.floor(ctx.sampleRate * 2.4);
  const ir = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = ir.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / ctx.sampleRate;
      const k = 0.15 + 0.8 * (t / 2.4); // more smoothing (darker) later on
      lp += (rnd() - lp) * (1 - k);
      // 25 ms pre-delay, then a fast build and a long exponential decay.
      d[i] = t < 0.025 ? 0 : lp * Math.min(1, (t - 0.025) / 0.02) * Math.exp(-(t - 0.025) / 0.55);
    }
  }
  const verb = ctx.createConvolver();
  verb.buffer = ir;
  const verbGain = ctx.createGain();
  verbGain.gain.value = 0.7;
  input.connect(verb).connect(verbGain).connect(out);

  const delay = ctx.createDelay(1);
  delay.delayTime.value = 0.32;
  const fb = ctx.createGain();
  fb.gain.value = 0.45;
  const tone = ctx.createBiquadFilter();
  tone.type = 'lowpass';
  tone.frequency.value = 2600;
  const echoGain = ctx.createGain();
  echoGain.gain.value = 0.6;
  input.connect(delay);
  delay.connect(tone).connect(fb).connect(delay);
  let echoOut = tone.connect(echoGain);
  if (ctx.createStereoPanner) {
    const pan = ctx.createStereoPanner();
    pan.pan.value = 0.25;
    echoOut = echoOut.connect(pan);
  }
  echoOut.connect(out);
  echoOut.connect(verb); // repeats feed the reverb too, so they sit in the room
}

// Announcer voice lines: Kenny's pack for multi-kills and victory/defeat,
// plus "The bomb has been planted" (see README). A missing file just isn't loaded.
const CLIPS = Object.fromEntries(
  ['doublekill', 'triplekill', 'quadrakill', 'pentakill', 'victory', 'defeat', 'planted'].map((k) => [`announce_${k}`, `/audio/announcer/${k}.mp3`]),
);

// Recorded effects from the sound pack: game name -> file variants in
// public/audio/sfx/ (one is picked at random each time it plays).
const n4 = (base) => [1, 2, 3, 4].map((i) => base + i);
const GROUPS = {
  shot_usp: ['usp_unsil-1'],
  shot_deagle: ['deagle-1', 'deagle-2'],
  shot_uzi: ['mac10-1'],
  shot_mp5: ['mp5-2'],
  shot_ump45: ['ump45-1'],
  shot_p90: ['p90-1'],
  shot_shotgun: ['m3-1'],
  shot_autoshotgun: ['xm1014-1'],
  shot_famas: ['famas-2'],
  shot_ak47: ['ak47-2'],
  shot_m4a1: ['m4a1_unsil-1', 'm4a1_unsil-2'],
  shot_awp: ['awp1'],
  shot_minigun: ['m249-2'],
  // CS 1.6: glock18-2 is the single shot, glock18-1 the burst-fire shot.
  shot_glock18: ['glock18-2'],
  shot_glock18_burst: ['glock18-1'],
  shot_p228: ['p228-1'],
  shot_fiveseven: ['fiveseven-1'],
  shot_elites: ['elite_fire'],
  shot_mac10: ['mac10-1'],
  shot_tmp: ['tmp-1', 'tmp-2'],
  shot_galil: ['galil-2'],
  shot_sg552: ['sg552-1', 'sg552-2'],
  shot_aug: ['aug-1'],
  shot_scout: ['scout_fire-1'],
  shot_g3sg1: ['g3sg1-1'],
  shot_sg550: ['sg550-1'],
  shot_m249: ['m249-2'],
  magOut: ['clipout1'],
  magIn: ['clipin1'],
  dryPistol: ['dryfire_pistol'],
  dryRifle: ['dryfire_rifle'],
  hitBody: ['bhit_flesh-1', 'bhit_flesh-2', 'bhit_flesh-3'],
  hitKevlar: ['bhit_kevlar-1'],
  hitHead: n4('headshot'),
  hitHelmet: ['bhit_helmet-1'],
  ricConcrete: ['ric_conc-1', 'ric_conc-2'],
  ricMetal: ['ric_metal-1', 'ric_metal-2'],
  knifeSlash: ['knife_slash1', 'knife_slash2'],
  knifeStab: ['knife_stab'],
  knifeHit: n4('knife_hit'),
  knifeWall: ['knife_hitwall1'],
  knifeDeploy: ['knife_deploy1'],
  step: n4('pl_step'),
  stepDirt: n4('pl_dirt'),
  stepMetal: n4('pl_metal'),
  stepGrate: n4('pl_grate'),
  stepTile: n4('pl_tile'),
  splash: n4('pl_slosh'),
  pinpull: ['pinpull'],
  heBounce: ['he_bounce-1'],
  heExplode: ['hegrenade-2'],
  smokePop: ['sg_explode'],
  nadeBounceSoft: ['grenade_hit1', 'grenade_hit2', 'grenade_hit3'],
  zoom: ['zoom'],
  keypad0: ['c4_click'],
  keypad1: ['c4_click'],
  keypad2: ['c4_click'],
  bombPlant: ['c4_plant'],
  bombDisarm: ['c4_disarm'],
  defused: ['c4_disarmed'],
  explode: ['c4_explode1'],
};

// Reload parts, played on the beat of the viewmodel animation: weapon ->
// [fraction of the reload time, file, volume]. Shotguns load shell by shell
// (SHELL_SOUNDS) and pump at the end (RELOADED_SOUNDS).
export const RELOAD_SOUNDS = {
  usp: [[0.14, 'usp_clipout', 0.6], [0.6, 'usp_clipin', 0.65], [0.69, 'usp_slideback', 0.55]],
  deagle: [[0.14, 'de_clipout', 0.6], [0.6, 'de_clipin', 0.65], [0.69, 'p228_sliderelease', 0.55]],
  uzi: [[0.14, 'mac10_clipout', 0.6], [0.6, 'mac10_clipin', 0.65], [0.8, 'mac10_boltpull', 0.55]],
  mp5: [[0.14, 'mp5_clipout', 0.6], [0.6, 'mp5_clipin', 0.65], [0.8, 'mp5_slideback', 0.55]],
  ump45: [[0.14, 'ump45_clipout', 0.6], [0.6, 'ump45_clipin', 0.65], [0.8, 'ump45_boltslap', 0.55]],
  p90: [[0.1, 'p90_cliprelease', 0.5], [0.18, 'p90_clipout', 0.6], [0.6, 'p90_clipin', 0.65], [0.8, 'p90_boltpull', 0.55]],
  famas: [[0.14, 'famas_clipout', 0.6], [0.6, 'famas_clipin', 0.65], [0.8, 'famas_forearm', 0.55]],
  ak47: [[0.14, 'ak47_clipout', 0.6], [0.6, 'ak47_clipin', 0.65], [0.8, 'ak47_boltpull', 0.55]],
  m4a1: [[0.14, 'm4a1_clipout', 0.6], [0.6, 'm4a1_clipin', 0.65], [0.8, 'm4a1_boltpull', 0.55]],
  awp: [[0.14, 'awp_clipout', 0.6], [0.6, 'awp_clipin', 0.65]],
  minigun: [[0.08, 'm249_coverup', 0.55], [0.25, 'm249_boxout', 0.6], [0.5, 'm249_boxin', 0.65], [0.66, 'm249_chain', 0.55], [0.85, 'm249_coverdown', 0.6]],
  m249: [[0.08, 'm249_coverup', 0.55], [0.25, 'm249_boxout', 0.6], [0.5, 'm249_boxin', 0.65], [0.66, 'm249_chain', 0.55], [0.85, 'm249_coverdown', 0.6]],
  glock18: [[0.14, 'clipout1', 0.6], [0.6, 'clipin1', 0.65], [0.69, 'p228_sliderelease', 0.55]],
  p228: [[0.14, 'p228_clipout', 0.6], [0.6, 'p228_clipin', 0.65], [0.69, 'p228_sliderelease', 0.55]],
  fiveseven: [[0.14, 'fiveseven_clipout', 0.6], [0.6, 'fiveseven_clipin', 0.65], [0.69, 'fiveseven_slidepull', 0.55]],
  elites: [[0.05, 'elite_reloadstart', 0.5], [0.14, 'elite_clipout', 0.6], [0.45, 'elite_leftclipin', 0.65], [0.62, 'elite_rightclipin', 0.65], [0.8, 'elite_sliderelease', 0.55]],
  mac10: [[0.14, 'mac10_clipout', 0.6], [0.6, 'mac10_clipin', 0.65], [0.8, 'mac10_boltpull', 0.55]],
  tmp: [[0.14, 'clipout1', 0.6], [0.6, 'clipin1', 0.65], [0.8, 'mp5_slideback', 0.5]],
  galil: [[0.14, 'galil_clipout', 0.6], [0.6, 'galil_clipin', 0.65], [0.8, 'galil_boltpull', 0.55]],
  sg552: [[0.14, 'sg552_clipout', 0.6], [0.6, 'sg552_clipin', 0.65], [0.8, 'sg552_boltpull', 0.55]],
  aug: [[0.14, 'aug_clipout', 0.6], [0.6, 'aug_clipin', 0.65], [0.8, 'aug_boltpull', 0.55]],
  scout: [[0.14, 'scout_clipout', 0.6], [0.6, 'scout_clipin', 0.65]],
  g3sg1: [[0.14, 'g3sg1_clipout', 0.6], [0.6, 'g3sg1_clipin', 0.65], [0.8, 'g3sg1_slide', 0.55]],
  sg550: [[0.14, 'sg550_clipout', 0.6], [0.6, 'sg550_clipin', 0.65], [0.8, 'sg550_boltpull', 0.55]],
};
export const SHELL_SOUNDS = { shotgun: 'm3_insertshell', autoshotgun: 'xm1014_insertshell' };
export const RELOADED_SOUNDS = { awp: 'scout_bolt', scout: 'scout_bolt', shotgun: 'm3_pump' };
// Drawing a gun: its own CS 1.6 draw sound, a slide racked, a bolt pulled
// or a mag slapped home, so each gun sounds different when you switch to it.
export const DEPLOY_SOUNDS = {
  // Pistols: the slide.
  glock18: 'slideback1', usp: 'usp_sliderelease', p228: 'p228_slidepull', deagle: 'de_deploy',
  fiveseven: 'fiveseven_sliderelease', elites: 'elite_deploy',
  // Shotguns: the pump, or the XM1014's bolt let go.
  shotgun: 'm3_pump', autoshotgun: 'sliderelease1',
  // SMGs: the bolt or charging handle.
  tmp: 'clipin1', uzi: 'boltpull1', mac10: 'mac10_boltpull', mp5: 'mp5_slideback', ump45: 'ump45_boltslap', p90: 'p90_boltpull',
  // Rifles and snipers.
  galil: 'galil_boltpull', famas: 'famas_forearm', ak47: 'ak47_boltpull', m4a1: 'm4a1_deploy', sg552: 'sg552_boltpull',
  aug: 'aug_forearm', scout: 'scout_bolt', awp: 'awp_deploy', g3sg1: 'g3sg1_slide', sg550: 'sg550_boltpull',
  // Machine guns: the belt.
  m249: 'm249_chain', minigun: 'boltup',
  // Grenades: a light tink of the can; the bomb: one keypad beep.
  hegrenade: 'he_draw', smokegrenade: 'smoke_draw', c4: 'c4_click',
};
// Buying gear you never hold in your hands: its own sound instead of the
// buy blip. Guns don't need one: buying a gun draws it (DEPLOY_SOUNDS).
export const BUY_SOUNDS = {
  kevlar: ['kevlar_buy'], kevlarHelmet: ['kevlar_buy', 'helmet_buy'], defuser: ['defuser_buy'],
  hegrenade: ['he_draw'], smokegrenade: ['smoke_draw'], ammo: ['clipin1'],
};

// Surface under the feet -> footstep sound. Wood has no file in the pack,
// so it uses the plain concrete steps.
export const STEP_SOUNDS = { concrete: 'step', wood: 'step', metal: 'stepMetal', grate: 'stepGrate', tile: 'stepTile', dirt: 'stepDirt', sand: 'stepDirt', snow: 'stepDirt', foliage: 'stepDirt' };

// Every sample: name -> [urls].
export const SAMPLES = (() => {
  const out = {};
  const url = (f) => `/audio/sfx/${f}.mp3`;
  for (const [name, files] of Object.entries(GROUPS)) out[name] = files.map(url);
  const singles = [
    ...Object.values(RELOAD_SOUNDS).flat().map((r) => r[1]),
    ...Object.values(SHELL_SOUNDS), ...Object.values(RELOADED_SOUNDS), ...Object.values(DEPLOY_SOUNDS), ...Object.values(BUY_SOUNDS).flat(),
  ];
  for (const f of singles) out[f] = [url(f)];
  return out;
})();

// Decoded mp3s start with a few ms of encoder padding (Safari keeps it), which
// would delay every gunshot. Cut the silent lead-in and bring every sample to
// the same peak as the synthesized buffers so the call-site volumes match.
function tidy(ctx, buf) {
  const d = buf.getChannelData(0);
  let peak = 0;
  for (let i = 0; i < d.length; i++) peak = Math.max(peak, Math.abs(d[i]));
  if (peak === 0) return buf;
  let start = 0;
  while (start < d.length && Math.abs(d[start]) < peak * 0.01) start++;
  start = Math.max(0, start - Math.floor(buf.sampleRate * 0.001));
  const n = d.length - start;
  const out = ctx.createBuffer(1, n, buf.sampleRate);
  const o = out.getChannelData(0);
  const k = 0.9 / peak;
  for (let i = 0; i < n; i++) o[i] = d[start + i] * k;
  return out;
}

export class Audio {
  constructor() {
    this.ctx = null;
    this.buffers = {};
    this.volume = 0.6;
    this.listener = { x: 0, y: 0, z: 0, yaw: 0 };
    this.sfxOn = true; // off on the main menu and while paused
    this.sfx = null; // game sounds go through this gain, so pausing can cut them at once
    this.voice = null; // announcer lines: own bus, so ducking the game sounds leaves them clear
    this.duckLevel = 1; // < 1 while a voice line plays
  }

  // Game sounds on or off. Off also silences sounds already playing.
  setSfx(on) {
    this.sfxOn = on;
    if (!this.sfx) return;
    this.ramp(this.sfx.gain, on ? this.duckLevel : 0, 0.05);
    this.ramp(this.voice.gain, on ? 1 : 0, 0.05);
  }

  ramp(g, to, time) {
    const now = this.ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(to, now + time);
  }

  // Pull the game sounds down to `level` for `seconds` (an announcer line),
  // then bring them back.
  duck(seconds, level = 0.35) {
    if (!this.sfx) return;
    this.duckLevel = level;
    if (this.sfxOn) this.ramp(this.sfx.gain, level, 0.06);
    clearTimeout(this.duckTimer);
    this.duckTimer = setTimeout(() => {
      this.duckLevel = 1;
      if (this.sfxOn) this.ramp(this.sfx.gain, 1, 0.4);
    }, seconds * 1000);
  }

  // Must be called from a user gesture (iOS requirement).
  unlock() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC({ latencyHint: 'interactive' });
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      // Gentle compressor so stacked shots don't clip.
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = -10; comp.knee.value = 8; comp.ratio.value = 4;
      this.master.connect(comp).connect(this.ctx.destination);
      this.sfx = this.ctx.createGain();
      this.sfx.gain.value = this.sfxOn ? 1 : 0;
      // Muffles the game sounds while your head is under water.
      this.muffle = this.ctx.createBiquadFilter();
      this.muffle.type = 'lowpass';
      this.muffle.frequency.value = 22000;
      this.sfx.connect(this.muffle).connect(this.master);
      this.voice = this.ctx.createGain();
      this.voice.gain.value = this.sfxOn ? 1 : 0;
      this.voice.connect(this.master);
      // Announcer lines go in through voiceIn: dry, plus a big arena reverb
      // and a slap echo, so every multi-kill call booms like a stadium PA.
      this.voiceIn = this.ctx.createGain();
      arenaVoice(this.ctx, this.voiceIn, this.voice);
      this.build();
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
  }

  // Head under water: everything goes dull and low.
  setUnderwater(on) {
    if (!this.muffle || this.underwater === on) return;
    this.underwater = on;
    const f = this.muffle.frequency, now = this.ctx.currentTime;
    f.cancelScheduledValues(now);
    f.setValueAtTime(f.value, now);
    f.exponentialRampToValueAtTime(on ? 550 : 22000, now + 0.12);
  }

  setVolume(v) {
    this.volume = v;
    if (this.master) this.master.gain.value = v;
  }

  build() {
    for (const [name, d] of Object.entries(buildAll())) this.buffers[name] = Array.isArray(d) ? d.map((x) => toBuffer(this.ctx, x)) : toBuffer(this.ctx, d);
    this.loadClips(CLIPS);
    this.loadSamples(SAMPLES);
  }

  // Sound-pack samples. A name keeps its synthesized buffer until the first
  // variant decodes; after that it plays a random loaded variant.
  loadSamples(samples) {
    const loaded = {};
    for (const [name, urls] of Object.entries(samples)) {
      for (const url of urls) {
        this.fetchBuffer(url)
          .then((buf) => {
            const list = (loaded[name] ??= []);
            list.push(tidy(this.ctx, buf));
            this.buffers[name] = list;
          })
          .catch(() => { /* keep the synthesized sound */ });
      }
    }
  }

  fetchBuffer(url) {
    return fetch(url)
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(url))))
      // Safari's old decodeAudioData only takes callbacks.
      .then((data) => new Promise((ok, bad) => this.ctx.decodeAudioData(data, ok, bad)));
  }

  // Is there anything (sample or synth) to play under this name?
  has(name) { return !!this.buffers[name]; }

  // Small recorded sounds: { name: url }. Each plays by name once loaded.
  loadClips(clips) {
    for (const [name, url] of Object.entries(clips)) {
      this.fetchBuffer(url)
        .then((buf) => { this.buffers[name] = buf; })
        .catch(() => { /* no announcer, no harm */ });
    }
  }

  setListener(x, y, z, yaw) {
    this.listener.x = x; this.listener.y = y; this.listener.z = z; this.listener.yaw = yaw;
  }

  // pos: world position or null for 2D (local player) sounds.
  // alt: a sound to play instead while `name` isn't loaded (yet).
  // voice: play on the announcer bus (not ducked) instead of the game bus.
  play(name, { pos = null, volume = 1, rate = 1, jitter = 0.04, range = 0, alt = null, voice = false } = {}) {
    if (alt && !this.buffers[name]) name = alt;
    if (!this.ctx || !this.sfxOn || !this.buffers[name]) return null;
    const c = this.ctx;
    const src = c.createBufferSource();
    const b = this.buffers[name];
    src.buffer = Array.isArray(b) ? b[Math.floor(Math.random() * b.length)] : b;
    src.playbackRate.value = rate * (1 + (Math.random() * 2 - 1) * jitter);
    const g = c.createGain();
    let gain = volume;
    let node = src.connect(g);
    if (pos) {
      const L = this.listener;
      const dx = pos[0] - L.x, dz = pos[2] - L.z;
      const dist = Math.hypot(dx, pos[1] - L.y, dz);
      // range: the sound fades out completely at this distance (footsteps),
      // instead of the usual long tail.
      if (range > 0) gain *= Math.max(0, 1 - dist / range) ** 2;
      else gain *= 1 / (1 + dist * 0.07);
      if (gain < 0.003) return null;
      if (c.createStereoPanner) {
        // Right vector of the listener.
        const rx = Math.cos(L.yaw), rz = -Math.sin(L.yaw);
        const pan = dist > 0.01 ? (dx * rx + dz * rz) / Math.hypot(dx, dz || 1e-6) : 0;
        const p = c.createStereoPanner();
        p.pan.value = Math.max(-1, Math.min(1, pan * 0.8));
        node = node.connect(p);
      }
      if (dist > 25) {
        const lp = c.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = Math.max(900, 9000 - dist * 90);
        node = node.connect(lp);
      }
    }
    g.gain.value = gain;
    node.connect(voice ? this.voiceIn : this.sfx);
    src.start();
    return src;
  }
}

// Fallback for a voice line with no recording: the browser's own speech
// voice, deep and a little slow. It can't go through the reverb.
export function speak(text, volume = 1) {
  try {
    const synth = globalThis.speechSynthesis;
    if (!synth) return false;
    synth.cancel();
    const u = new SpeechSynthesisUtterance(text);
    const voices = synth.getVoices();
    u.voice = voices.find((v) => /^en(-|_)(US|GB)/i.test(v.lang) && /male|daniel|david|alex|george|google uk english male/i.test(v.name))
      ?? voices.find((v) => /^en/i.test(v.lang)) ?? null;
    u.rate = 0.92;
    u.pitch = 0.7;
    u.volume = volume;
    synth.speak(u);
    return true;
  } catch {
    return false;
  }
}
