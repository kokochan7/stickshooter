// M4A1 detachable silencer: right-click toggle timer, weapon-switch cancel,
// silenced damage/falloff, tighter standing spread, lighter recoil, and wire sync.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game, emptyCmd } from '../src/sim/game.js';
import { WEAPONS } from '../src/sim/weapons.js';
import { TICK_DT } from '../src/sim/constants.js';
import { packOwn, packOther } from '../src/net/protocol.js';
import { YARD } from '../src/maps/yard.js';

function run(g, seconds, cmdFor = () => null) {
  const n = Math.round(seconds / TICK_DT);
  for (let i = 0; i < n; i++) {
    const cmds = new Map();
    for (const p of g.players) { const c = cmdFor(p, i); if (c) cmds.set(p.id, c); }
    g.tick(cmds);
  }
}

function m4Setup() {
  const g = new Game(YARD, { seed: 42 });
  const a = g.addPlayer({ name: 'A' });
  const b = g.addPlayer({ name: 'B' });
  g.spawn(a); g.spawn(b);
  a.frozenUntil = b.frozenUntil = 0;
  a.pos = [0, 0, -4]; a.prevPos = [0, 0, -4]; a.yaw = 0; a.pitch = 0; a.vel = [0, 0, 0]; a.onGround = true;
  b.pos = [0, 0, -14]; b.prevPos = [0, 0, -14]; b.yaw = Math.PI; b.vel = [0, 0, 0]; b.onGround = true;
  a.money = 16000;
  assert.ok(g.buy(a, 'm4a1', true));
  a.deployEnd = a.nextAttack = 0;
  g.drainEvents();
  return { g, a, b };
}

test('M4A1 right-click attaches and detaches the silencer after the animation timer', () => {
  const { g, a } = m4Setup();
  const dur = WEAPONS.m4a1.silencer.time;
  assert.ok(!a.weapons.primary.silenced);

  // Press right-click to start attaching.
  run(g, TICK_DT, (p) => (p === a ? { ...emptyCmd(), alt: true } : null));
  assert.equal(a.silencing, 1);
  assert.ok(g.drainEvents().some((e) => e.type === 'silencerStart' && e.on === true));
  assert.ok(!a.weapons.primary.silenced, 'not silenced until animation finishes');

  // Cannot fire mid-attach.
  const clipBefore = a.weapons.primary.clip;
  run(g, 0.3, (p) => (p === a ? { ...emptyCmd(), fire: true } : null));
  assert.equal(a.weapons.primary.clip, clipBefore, 'firing blocked while attaching silencer');

  // Finish attach animation.
  run(g, dur, () => emptyCmd());
  assert.equal(a.silencing, 0);
  assert.equal(a.weapons.primary.silenced, true);
  assert.ok(g.drainEvents().some((e) => e.type === 'silencer' && e.on === true));

  // Protocol packs silenced state for both owner and other players.
  assert.equal(packOther(a).silenced, true);
  assert.ok('silencing' in packOwn(a) && 'silenceEnd' in packOwn(a));

  // Press right-click again to detach.
  run(g, TICK_DT, (p) => (p === a ? { ...emptyCmd(), alt: true } : null));
  assert.equal(a.silencing, -1);
  assert.ok(g.drainEvents().some((e) => e.type === 'silencerStart' && e.on === false));
  run(g, dur + 0.05, () => emptyCmd());
  assert.equal(a.silencing, 0);
  assert.equal(a.weapons.primary.silenced, false);
  assert.equal(packOther(a).silenced, false);
});

test('switching weapons mid-animation cancels the silencer toggle cleanly', () => {
  const { g, a } = m4Setup();
  run(g, TICK_DT, (p) => (p === a ? { ...emptyCmd(), alt: true } : null));
  assert.equal(a.silencing, 1);
  run(g, 0.4, () => emptyCmd());
  // Switch to pistol before attach finishes.
  run(g, TICK_DT, (p) => (p === a ? { ...emptyCmd(), slot: 'secondary' } : null));
  assert.equal(a.silencing, 0);
  assert.ok(!a.weapons.primary.silenced, 'silencer state did not flip when canceled');
});

test('silenced M4A1 has muted shot event, slightly lower damage, tighter spread, and lighter recoil', () => {
  const { g, a, b } = m4Setup();
  const unsilSpread = g.currentSpread(a, WEAPONS.m4a1, 'stand');

  // Unsilenced 1-shot chest damage and 8-shot recoil climb.
  b.health = 1000;
  g.fire(a, a.weapons.primary, WEAPONS.m4a1);
  const unsilShot = g.drainEvents().find((e) => e.type === 'shot');
  assert.equal(unsilShot.silenced, undefined);
  const unsilDmg = 1000 - b.health;

  a.punch = [0, 0]; a.shotsFired = 0; a.shotSeed = 10;
  for (let i = 0; i < 8; i++) g.fire(a, a.weapons.primary, WEAPONS.m4a1);
  const unsilPunch = a.punch[0];

  // Now attach silencer and compare.
  a.weapons.primary.silenced = true;
  a.weapons.primary.clip = 30;
  a.shotsFired = 0; a.punch = [0, 0]; a.shotSeed = 10;
  const silSpread = g.currentSpread(a, WEAPONS.m4a1, 'stand');
  assert.ok(silSpread < unsilSpread, `silenced spread (${silSpread}) < unsilenced (${unsilSpread})`);

  b.health = 1000;
  g.drainEvents();
  g.fire(a, a.weapons.primary, WEAPONS.m4a1);
  const silShot = g.drainEvents().find((e) => e.type === 'shot');
  assert.equal(silShot.silenced, true, 'shot event carries silenced: true');
  const silDmg = 1000 - b.health;
  assert.ok(silDmg > 0 && silDmg < unsilDmg, `silenced damage (${silDmg}) < unsilenced (${unsilDmg})`);

  a.punch = [0, 0]; a.shotsFired = 0; a.shotSeed = 10;
  for (let i = 0; i < 8; i++) g.fire(a, a.weapons.primary, WEAPONS.m4a1);
  const silPunch = a.punch[0];
  assert.ok(silPunch < unsilPunch, `silenced recoil (${silPunch.toFixed(2)}) < unsilenced (${unsilPunch.toFixed(2)})`);
});
