import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../src/sim/game.js';
import { BotBrain } from '../src/sim/bot.js';
import { World, rayBox } from '../src/sim/world.js';
import { WEAPONS } from '../src/sim/weapons.js';
import { MAPS } from '../src/maps/index.js';
import { TICK_DT } from '../src/sim/constants.js';

const makeWeapon = (id) => ({ id, clip: WEAPONS[id].clip, reserve: WEAPONS[id].reserve });

function bruteRaycast(boxes, ox, oy, oz, dx, dy, dz, maxDist) {
  let best = null;
  for (const b of boxes) {
    const h = rayBox(ox, oy, oz, dx, dy, dz, b.min, b.max);
    if (h && h.tEnter >= 0 && h.tEnter <= maxDist && (!best || h.tEnter < best.t)) {
      best = { t: h.tEnter, tExit: h.tExit, box: b, normal: h.normal };
    }
  }
  return best;
}

function bruteOverlapping(boxes, minX, minY, minZ, maxX, maxY, maxZ) {
  const EPS = 1e-4;
  const out = [];
  for (const b of boxes) {
    if (minX < b.max[0] - EPS && maxX > b.min[0] + EPS &&
        minY < b.max[1] - EPS && maxY > b.min[1] + EPS &&
        minZ < b.max[2] - EPS && maxZ > b.min[2] + EPS) out.push(b.id);
  }
  return out.sort((a, b) => a - b);
}

test('World spatial grid matches brute-force raycast, visible, overlaps, and overlapping', () => {
  for (const mapId of ['yard', 'dunes', 'warehouse']) {
    const map = MAPS[mapId];
    const world = new World(map.boxes);
    const [minX, minZ] = map.bounds.min, [maxX, maxZ] = map.bounds.max;
    let seed = 0x12345678 ^ mapId.charCodeAt(0);
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const rx = () => minX + rnd() * (maxX - minX);
    const rz = () => minZ + rnd() * (maxZ - minZ);
    const ry = () => -1 + rnd() * 14;

    // 400 random rays for raycast & visible equivalence
    for (let i = 0; i < 400; i++) {
      const ax = rx(), ay = ry(), az = rz();
      const bx = rx(), by = ry(), bz = rz();
      const vx = bx - ax, vy = by - ay, vz = bz - az;
      const len = Math.hypot(vx, vy, vz);
      if (len < 1e-4) continue;
      const dx = vx / len, dy = vy / len, dz = vz / len;

      const got = world.raycast(ax, ay, az, dx, dy, dz, len);
      const exp = bruteRaycast(world.boxes, ax, ay, az, dx, dy, dz, len);
      assert.equal(!!got, !!exp, `${mapId} ray ${i} hit mismatch`);
      if (got && exp) {
        assert.ok(Math.abs(got.t - exp.t) < 1e-6, `${mapId} ray ${i} t mismatch: ${got.t} vs ${exp.t}`);
      }
      assert.equal(world.visible(ax, ay, az, bx, by, bz), !exp, `${mapId} ray ${i} visible mismatch`);
    }

    // 200 random AABBs for overlaps & overlapping equivalence
    const out = [];
    for (let i = 0; i < 200; i++) {
      const cx = rx(), cy = ry(), cz = rz();
      const hx = 0.2 + rnd() * 3.5, hy = 0.2 + rnd() * 3.5, hz = 0.2 + rnd() * 3.5;
      const gotList = world.overlapping(cx - hx, cy - hy, cz - hz, cx + hx, cy + hy, cz + hz, out).map((b) => b.id).sort((a, b) => a - b);
      const expList = bruteOverlapping(world.boxes, cx - hx, cy - hy, cz - hz, cx + hx, cy + hy, cz + hz);
      assert.deepEqual(gotList, expList, `${mapId} aabb ${i} overlapping mismatch`);
      assert.equal(!!world.overlaps(cx - hx, cy - hy, cz - hz, cx + hx, cy + hy, cz + hz), expList.length > 0, `${mapId} aabb ${i} overlaps mismatch`);
    }
  }
});

test('BotBrain.dispose removes bot from team registry without leaks', () => {
  const g = new Game(MAPS.yard, { seed: 1, mode: 'teams' });
  const p1 = g.addPlayer({ name: 'B1', team: 'red', isBot: true });
  const p2 = g.addPlayer({ name: 'B2', team: 'red', isBot: true });
  const p3 = g.addPlayer({ name: 'B3', team: 'red', isBot: true });
  g.spawn(p1); g.spawn(p2); g.spawn(p3);
  const b1 = new BotBrain(g, p1, null, 'normal');
  const b2 = new BotBrain(g, p2, null, 'normal');
  const b3 = new BotBrain(g, p3, null, 'normal');

  assert.equal(b1.team().length, 3);
  assert.equal(b1.allies().length, 2);

  b2.dispose();
  g.removePlayer(p2.id);
  assert.equal(b1.team().length, 2);
  assert.equal(b1.allies().length, 1);
  assert.equal(b1.allies()[0], b3);
});

test('BotBrain skips AI when controlledBy is set', () => {
  const g = new Game(MAPS.yard, { seed: 2, mode: 'teams' });
  const p = g.addPlayer({ name: 'Bot', team: 'red', isBot: true });
  g.spawn(p);
  p.frozenUntil = 0;
  const b = new BotBrain(g, p, null, 'hard');
  p.controlledBy = 999;

  const cmd = b.think(TICK_DT);
  assert.equal(cmd.fwd, 0);
  assert.equal(cmd.side, 0);
  assert.equal(cmd.fire, false);
  assert.equal(cmd.jump, false);
  assert.equal(b.team().includes(b), false);
});

test('BotBrain does not accumulate stuckTime or jump during freeze time', () => {
  const g = new Game(MAPS.dunes, { seed: 3, mode: 'teams' });
  const p = g.addPlayer({ name: 'Bot', team: 'red', isBot: true });
  const b = new BotBrain(g, p, null, 'hard');
  g.restartMatch(); // puts players in freeze time
  assert.ok(g.frozen(p), 'player should start frozen');
  p.weapons.primary = makeWeapon('ak47');
  p.active = 'secondary';

  let switchedToPrimary = false;
  for (let i = 0; i < 180; i++) { // 1.5 seconds (> 0.7s stuck threshold)
    const cmd = b.think(TICK_DT);
    if (cmd.slot === 'primary') switchedToPrimary = true;
    assert.equal(cmd.jump, false, 'should not jump while frozen');
    assert.equal(b.stuckTime, 0, 'stuckTime should remain 0 while frozen');
    assert.equal(b.path, null, 'should not compute A* path while frozen');
    g.tick(new Map([[p.id, cmd]]));
    if (!g.frozen(p)) break;
  }
  assert.ok(switchedToPrimary, 'bot should switch to primary during freeze');
});

test('Bot switches back to primary when idle and pulls loaded pistol when primary empties up close', () => {
  const g = new Game(MAPS.yard, { seed: 4, mode: 'teams' });
  const bot = g.addPlayer({ name: 'Bot', team: 'red', isBot: true });
  const enemy = g.addPlayer({ name: 'Enemy', team: 'blue', isBot: false });
  g.spawn(bot); g.spawn(enemy);
  bot.frozenUntil = 0; enemy.frozenUntil = 0;
  const brain = new BotBrain(g, bot, null, 'hard');
  brain.life = bot.life;
  brain.wasAlive = true;

  // Out of combat on secondary with loaded primary -> switch to primary
  bot.weapons.primary = makeWeapon('ak47');
  bot.weapons.secondary = makeWeapon('glock18');
  bot.active = 'secondary';
  brain.nextScan = g.time + 10;
  const idleCmd = brain.think(TICK_DT);
  assert.equal(idleCmd.slot, 'primary', 'should switch back to loaded primary out of combat');

  // Close-range combat with empty primary clip (still has reserve) -> switch to loaded pistol
  bot.active = 'primary';
  bot.weapons.primary.clip = 0;
  bot.weapons.primary.reserve = 60;
  bot.weapons.secondary.clip = 15;
  bot.pos = [0, 0, 0];
  enemy.pos = [0, 0, -6]; // 6 m away (< 12 m)
  brain.target = enemy.id;
  brain.targetVisible = true;
  brain.nextScan = g.time + 10;
  const fightCmd = brain.think(TICK_DT);
  assert.equal(fightCmd.slot, 'secondary', 'should pull loaded secondary at close range when primary clip is empty');
});

test('Sniper bot unscopes at point-blank range', () => {
  const g = new Game(MAPS.yard, { seed: 5, mode: 'teams' });
  const bot = g.addPlayer({ name: 'Sniper', team: 'red', isBot: true });
  const enemy = g.addPlayer({ name: 'Rusher', team: 'blue', isBot: false });
  g.spawn(bot); g.spawn(enemy);
  bot.frozenUntil = 0; enemy.frozenUntil = 0;
  const brain = new BotBrain(g, bot, null, 'hard');
  brain.life = bot.life;
  brain.wasAlive = true;

  bot.weapons.primary = makeWeapon('awp');
  bot.active = 'primary';
  bot.zoom = 1;
  bot.pos = [0, 0, 0];
  enemy.pos = [0, 0, -3]; // 3 m (< 4.5 m unscope threshold)
  brain.target = enemy.id;
  brain.targetVisible = true;
  brain.nextScan = g.time + 10;

  const cmd = brain.think(TICK_DT);
  assert.equal(cmd.alt, true, 'scoped sniper should press alt to unscope at point-blank range');
});

test('HE grenade launch check blocks throwing directly into a close wall', () => {
  const g = new Game({
    name: 'walltest',
    bounds: { min: [-20, -20], max: [20, 20] },
    boxes: [
      { min: [-20, -1, -20], max: [20, 0, 20], material: 'concrete' },
      // Tall wall 1 m in front of the bot along -Z
      { min: [-5, 0, -1.5], max: [5, 8, -0.8], material: 'concrete' },
    ],
    spawns: [{ pos: [0, 0, 0], yaw: 0 }],
  }, { seed: 6, mode: 'ffa' });
  const bot = g.addPlayer({ name: 'Nader', isBot: true });
  g.spawn(bot);
  bot.frozenUntil = 0;
  bot.pos = [0, 0, 0];
  bot.weapons.primary = null;
  bot.weapons.secondary = null;
  bot.weapons.grenade = makeWeapon('hegrenade');
  const brain = new BotBrain(g, bot, null, 'hard');
  brain.life = bot.life;
  brain.wasAlive = true;
  brain.lastSeenPos = [0, 0, -12]; // behind the wall at z=-1

  // Even with heLevel forcing 100% throw attempt, the close wall blocks the throw.
  g.mode = 'gungame';
  brain.nadeNextTry = 0;
  brain.considerNade(null, 12, true);
  assert.equal(brain.nadeThrow, null, 'bot must not throw HE into wall 1 m in front of face');

  // With clear space behind (+Z), throwing succeeds.
  brain.lastSeenPos = [0, 0, 12];
  brain.nadeNextTry = 0;
  brain.considerNade(null, 12, true);
  assert.ok(brain.nadeThrow !== null, 'bot should throw HE when launch path is clear');
});

test('Burst tracking decrements accurately per shot at 120 Hz and minigun uses long bursts', () => {
  const g = new Game({
    name: 'flat',
    bounds: { min: [-30, -30], max: [30, 30] },
    boxes: [{ min: [-30, -1, -30], max: [30, 0, 30], material: 'concrete' }],
    spawns: [{ pos: [0, 0, 0], yaw: 0 }],
  }, { seed: 7, mode: 'teams' });
  const bot = g.addPlayer({ name: 'Bot', team: 'red', isBot: true });
  const enemy = g.addPlayer({ name: 'Target', team: 'blue', isBot: false });
  g.spawn(bot); g.spawn(enemy);
  bot.frozenUntil = 0; enemy.frozenUntil = 0;
  bot.pos = [0, 0, 0];
  enemy.pos = [0, 0, -10];
  bot.weapons.primary = makeWeapon('ak47');
  bot.active = 'primary';
  const brain = new BotBrain(g, bot, null, 'hard');
  brain.life = bot.life;
  brain.wasAlive = true;
  brain.yaw = 0;
  brain.pitch = 0;
  brain.aimErr = [0, 0];
  brain.target = enemy.id;
  brain.targetVisible = true;
  brain.reactionUntil = 0;
  brain.nextScan = 100;
  brain.burstLeft = 1;
  brain.burstPauseUntil = 0;
  brain.lastFireSeen = bot.lastFire;

  // Simulate one shot firing on the previous tick
  bot.lastFire = g.time + 0.001;
  const cmd = brain.think(TICK_DT);
  assert.equal(brain.burstLeft, 0, 'burstLeft should decrement immediately on seen shot');
  assert.ok(brain.burstPauseUntil > g.time, 'burstPauseUntil should be set immediately');
  assert.equal(cmd.fire, false, 'should not hold fire for an extra stray tick after burst finishes');

  // Minigun spin-up burst sizing
  bot.weapons.primary = makeWeapon('minigun');
  bot.active = 'primary';
  brain.burstLeft = 0;
  brain.burstPauseUntil = 0;
  brain.lastFireSeen = bot.lastFire;
  brain.think(TICK_DT);
  assert.ok(brain.burstLeft >= 16, `minigun burstLeft should be >= 16 to preserve spin-up, got ${brain.burstLeft}`);
});

test('BotBrain backs off instead of thrashing A* at 120 Hz on unreachable goals', () => {
  const g = new Game(MAPS.yard, { seed: 8, mode: 'teams' });
  const bot = g.addPlayer({ name: 'Bot', team: 'red', isBot: true });
  g.spawn(bot);
  bot.frozenUntil = 0;
  const brain = new BotBrain(g, bot, null, 'hard');
  brain.life = bot.life;
  brain.wasAlive = true;
  brain.nextScan = 100;

  let pathCalls = 0;
  brain.routeTo = () => { pathCalls++; return null; };
  brain.objective = () => ({ goal: [10, 0, 10], urgent: true });
  g.objective = 'bomb';

  for (let i = 0; i < 60; i++) { // 0.5 seconds at 120 Hz
    brain.think(TICK_DT);
    g.time += TICK_DT;
  }
  assert.equal(pathCalls, 1, `should back off after failed path instead of calling routeTo every tick (called ${pathCalls}x)`);
});
