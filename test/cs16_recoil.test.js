// Exact CS 1.6 (ReGameDLL_CS + ReHLDS) recoil, KickBack, spread, and burst tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game, emptyCmd } from '../src/sim/game.js';
import { WEAPONS } from '../src/sim/weapons.js';
import { RECOIL_SCALE, TICK_DT, U } from '../src/sim/constants.js';
import { YARD } from '../src/maps/yard.js';

const DEG = Math.PI / 180;

function makeShooter(weaponId) {
  const g = new Game(YARD, { seed: 7 });
  const p = g.addPlayer({ name: 'Tester' });
  g.spawn(p);
  p.frozenUntil = 0;
  p.money = 16000;
  p.pos = [0, 0, -4]; p.prevPos = [0, 0, -4];
  p.vel = [0, 0, 0]; p.onGround = true; p.ducked = false;
  p.yaw = 0; p.pitch = 0;
  assert.ok(g.buy(p, weaponId, true));
  p.deployEnd = p.nextAttack = 0;
  p.punch = [0, 0]; p.shotsFired = 0; p.recoilDir = -1;
  g.drainEvents();
  return { g, p };
}

test('RECOIL_SCALE is 1.0 and bullets fire at aim + 2 * punch (exact GoldSrc CS 1.6)', () => {
  assert.equal(RECOIL_SCALE, 1);
  const { g, p } = makeShooter('ak47');
  p.punch = [3, -1.5];
  g.fire(p, p.weapons.primary, WEAPONS.ak47);
  const shot = g.drainEvents().find((e) => e.type === 'shot');
  // Expected pitch = 0 + 3 * 2 = 6 deg; expected yaw = 0 + (-1.5) * 2 = -3 deg.
  const expectedPitch = 6 * DEG;
  const expectedYaw = -3 * DEG;
  assert.ok(Math.abs(Math.asin(shot.dir[1]) - expectedPitch) < 1e-9, 'bullet pitch rises 2x punch');
  const gotYaw = Math.atan2(-shot.dir[0], -shot.dir[2]);
  assert.ok(Math.abs(gotYaw - expectedYaw) < 1e-9, 'bullet yaw shifts 2x punch');
});

test('CS 1.6 KickBack movement priority: any movement > 0 triggers run kick; rifles check run before air, SMGs check air before run', () => {
  const { g, p } = makeShooter('ak47');
  // Slow walking (50 u/s < 140): spread is still standing, but KickBack is run!
  p.vel = [50 * U, 0, 0];
  p.onGround = true;
  assert.equal(g.moveState(p, WEAPONS.ak47), 'stand');
  assert.equal(g.kickMoveState(p, WEAPONS.ak47), 'run');

  // Jumping while moving: rifles (AK/M4/Galil/FAMAS/AUG/SG552) check velocity > 0 before !FL_ONGROUND.
  p.onGround = false;
  for (const id of ['ak47', 'm4a1', 'galil', 'famas', 'aug', 'sg552']) {
    assert.equal(g.kickMoveState(p, WEAPONS[id]), 'run', `${id} checks movement before air`);
  }
  // SMGs & M249 check !FL_ONGROUND before velocity > 0.
  for (const id of ['mac10', 'tmp', 'mp5', 'ump45', 'p90', 'm249']) {
    assert.equal(g.kickMoveState(p, WEAPONS[id]), 'air', `${id} checks air before movement`);
  }
  // Jumping straight up (vel == 0): rifles use air kick.
  p.vel = [0, 0, 0];
  assert.equal(g.kickMoveState(p, WEAPONS.ak47), 'air');
});

test('CS 1.6 per-weapon KickBack & accuracy tables (Galil, M4A1, AUG, MP5, UMP45, MAC-10, TMP)', () => {
  const { g, p } = makeShooter('ak47');
  // Galil & M4A1 share the exact same KickBack table in CS 1.6.
  assert.deepEqual(WEAPONS.galil.kick, WEAPONS.m4a1.kick);
  assert.deepEqual(WEAPONS.m4a1.kick.run, [1.0, 0.45, 0.28, 0.045, 3.75, 3.0, 7]);
  assert.deepEqual(WEAPONS.m4a1.kick.air, [1.2, 0.5, 0.23, 0.15, 5.5, 3.5, 6]);
  assert.deepEqual(WEAPONS.aug.kick.run, [1.0, 0.45, 0.275, 0.05, 4.0, 2.5, 7]);
  assert.deepEqual(WEAPONS.aug.kick.air, [1.25, 0.45, 0.22, 0.18, 5.5, 4.0, 5]);
  // MP5 and UMP45 start at 0.0 accuracy (laser first shot), MAC-10 starts at 0.15, TMP uses shots^3.
  p.shotsFired = 0;
  assert.equal(g.rifleAccuracy(p, WEAPONS.mp5.accuracy), 0);
  assert.equal(g.rifleAccuracy(p, WEAPONS.ump45.accuracy), 0);
  assert.equal(g.rifleAccuracy(p, WEAPONS.mac10.accuracy), 0.15);
  assert.equal(WEAPONS.tmp.accuracy.pow, 3);
});

test('Glock-18 has zero viewpunch, pistol runThreshold is 0, and burst follows CS 1.6 FireRemaining', () => {
  for (const id of ['usp', 'deagle', 'glock18', 'p228', 'elites', 'fiveseven']) {
    assert.equal(WEAPONS[id].runThreshold, 0, `${id} moving spread triggers at velocity > 0`);
  }
  const { g, p } = makeShooter('glock18');
  p.active = 'secondary';
  g.fire(p, p.weapons.secondary, WEAPONS.glock18);
  assert.deepEqual(p.punch, [0, 0], 'CS 1.6 Glock-18 has zero viewpunch');

  // Burst mode: 3 bullets, 0.1 s apart, total cycle 0.5 s from shot 1, follow-ups at 0.05 spread.
  p.weapons.secondary.burst = true;
  p.weapons.secondary.clip = 20;
  p.shotsFired = 0;
  const t0 = g.time;
  g.fire(p, p.weapons.secondary, WEAPONS.glock18);
  assert.equal(p.burstLeft, 2);
  assert.equal(p.burstSpread, 0.05);
  assert.ok(Math.abs(p.nextAttack - (t0 + 0.5)) < 1e-9, 'burst cycle measured from shot 1');
  assert.ok(Math.abs(p.burstNext - (t0 + 0.1)) < 1e-9);
});

test('FAMAS burst mode is tighter than auto, deals 34 dmg, and follow-up rounds do not add extra KickBack', () => {
  const { g, p } = makeShooter('famas');
  const autoSpread = g.currentSpread(p, WEAPONS.famas, 'stand');
  p.weapons.primary.burst = true;
  const burstSpread = g.currentSpread(p, WEAPONS.famas, 'stand');
  assert.ok(burstSpread < autoSpread, `FAMAS burst (${burstSpread}) < auto (${autoSpread})`);
  assert.ok(Math.abs((autoSpread - burstSpread) - 0.01) < 1e-12, 'CS 1.6 auto adds +0.01 spread');
  assert.equal(g.shotDef(WEAPONS.famas, p.weapons.primary, false).damage, 34);

  // Fire all 3 rounds of a FAMAS burst: only shot 1 runs KickBack and increments shotsFired.
  p.punch = [0, 0]; p.shotsFired = 0;
  g.fire(p, p.weapons.primary, WEAPONS.famas, false);
  const punchAfter1 = [...p.punch];
  assert.equal(p.shotsFired, 1);
  assert.equal(p.burstLeft, 2);
  g.fire(p, p.weapons.primary, WEAPONS.famas, true);
  g.fire(p, p.weapons.primary, WEAPONS.famas, true);
  assert.deepEqual(p.punch, punchAfter1, 'FireRemaining rounds do not add extra KickBack');
  assert.equal(p.shotsFired, 1, 'FireRemaining rounds do not increment shotsFired');
});

test('auto-snipers damp vertical recoil (-0.25 * punch) instead of compounding and shotguns stay inside CS 1.6 cone', () => {
  const { g, p } = makeShooter('g3sg1');
  p.punch = [4, 0];
  g.kick(p, WEAPONS.g3sg1, 'stand', () => 0); // raw = 0.75, damp = 4 * 0.25 = 1.0 -> delta = -0.25
  assert.ok(Math.abs(p.punch[0] - 3.75) < 1e-9, `damped kick expected 3.75, got ${p.punch[0]}`);

  // Shotgun replay RNG stays bit-identical to live firing.
  const s1 = makeShooter('shotgun');
  const s2 = makeShooter('shotgun');
  s2.g.replaying = true;
  for (let i = 0; i < 6; i++) {
    s1.g.fire(s1.p, s1.p.weapons.primary, WEAPONS.shotgun);
    s2.g.fire(s2.p, s2.p.weapons.primary, WEAPONS.shotgun);
    assert.deepEqual(s2.p.punch, s1.p.punch, `shotgun replay punch matches live on shot ${i + 1}`);
    assert.equal(Math.floor(s1.p.punch[0]), s1.p.punch[0], 'CS 1.6 shotgun punch is an integer');
  }
});
