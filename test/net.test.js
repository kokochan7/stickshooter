import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game, emptyCmd } from '../src/sim/game.js';
import { TICK_DT } from '../src/sim/constants.js';
import { isEnemy } from '../src/sim/combat.js';
import {
  sanitizeCmd, cleanName, cleanServerName, cleanRegion, packOwn, packOther, packDrops,
  roomMode, roomRegion, publicRoomId, makeCustomRoomId, pickRoom, REGIONS, OFFICIAL_ROOMS,
} from '../src/net/protocol.js';
import { createClientState, enqueueCmds, nextStepsForClient, LagHistory, MAX_CATCHUP_TICKS } from '../src/net/server.js';
import { YARD } from '../src/maps/yard.js';

test('free-for-all players are enemies, teammates are not', () => {
  const a = { team: 'ffa' }, b = { team: 'ffa' }, c = { team: 'white' }, d = { team: 'white' };
  assert.ok(isEnemy(a, b));
  assert.ok(!isEnemy(a, a));
  assert.ok(!isEnemy(c, d));
  assert.ok(isEnemy(c, a));
});

test('sanitizeCmd clamps and drops junk', () => {
  const c = sanitizeCmd({ fwd: 9, side: -3, fire: 1, yaw: NaN, pitch: 5, slot: 'knife', actions: [{ type: 'buy', item: 'awp' }, { type: 'money', amount: 1e9 }], evil: true });
  assert.equal(c.fwd, 1);
  assert.equal(c.side, -1);
  assert.equal(c.fire, true);
  assert.equal(c.yaw, 0);
  assert.ok(c.pitch <= Math.PI / 2);
  assert.equal(c.slot, null);
  assert.deepEqual(c.actions, [{ type: 'buy', item: 'awp' }]);
  assert.equal(c.evil, undefined);
});

test('cleanName strips markup and caps length', () => {
  assert.equal(cleanName('<b>Kenny</b>'), 'bKennyb');
  assert.equal(cleanName(''), 'Player');
  assert.ok(cleanName('x'.repeat(50)).length <= 16);
});

test('snapshots survive JSON and carry what the client needs', () => {
  const g = new Game(YARD, { seed: 1 });
  const p = g.addPlayer({ name: 'A', team: 'ffa' });
  g.spawn(p);
  const own = JSON.parse(JSON.stringify(packOwn(p)));
  assert.deepEqual(own.pos, p.pos);
  assert.equal(own.weapons.secondary.id, 'usp');
  const other = JSON.parse(JSON.stringify(packOther(p)));
  assert.equal(other.weapon, 'usp');
  assert.equal(other.money, undefined, 'others should not see your money');
});

test('lag compensation hook wraps each shot and is undone', () => {
  const g = new Game(YARD, { seed: 2 });
  const a = g.addPlayer({ name: 'A', team: 'ffa' });
  const b = g.addPlayer({ name: 'B', team: 'ffa' });
  g.spawn(a); g.spawn(b);
  // A stands in the open, facing north.
  a.pos = [0, 0, -6]; a.prevPos = [0, 0, -6]; a.yaw = 0;
  // Put B somewhere A can't hit, but "rewind" B into A's sights.
  b.pos = [24, 0, 24];
  let calls = 0;
  g.lagComp = (shooter) => {
    calls++;
    assert.equal(shooter, a);
    const saved = b.pos;
    b.pos = [a.pos[0] - Math.sin(a.yaw) * 2.5, a.pos[1], a.pos[2] - Math.cos(a.yaw) * 2.5]; // right in front
    return () => { b.pos = saved; };
  };
  for (let i = 0; i < 64; i++) g.tick(new Map([[a.id, { ...emptyCmd(), fire: i === 50, yaw: a.yaw, pitch: 0 }]]));
  assert.equal(calls, 1);
  assert.deepEqual(b.pos, [24, 0, 24], 'B is put back after the trace');
  assert.ok(b.health < 100 || !b.alive, 'the rewound B was hit');
});

test('room names pick the mode, and team switches survive sanitizeCmd', () => {
  assert.equal(roomMode('public'), 'ffa');
  assert.equal(roomMode('public-teams'), 'teams');
  assert.equal(roomMode('teamsters'), 'ffa');
  const c = sanitizeCmd({ actions: [{ type: 'team', team: 'blue' }, { type: 'team', team: 'green' }] });
  assert.deepEqual(c.actions, [{ type: 'team', team: 'blue' }]);
  const p = new Game(YARD, { mode: 'teams' }).addPlayer({ name: 'a' });
  assert.equal(packOwn(p).team, 'red');
});

test('pickRoom keeps your mode unless only the other mode has people', () => {
  assert.equal(pickRoom('ffa', {}), 'public');
  assert.equal(pickRoom('teams', {}), 'public-teams');
  assert.equal(pickRoom('ffa', { public: 0, 'public-teams': 2 }), 'public-teams');
  assert.equal(pickRoom('teams', { public: 1, 'public-teams': 0 }), 'public');
  assert.equal(pickRoom('ffa', { public: 1, 'public-teams': 5 }), 'public');
});

test('drop / pickup actions and the knife slot survive sanitizeCmd', () => {
  const c = sanitizeCmd({ slot: 'melee', actions: [{ type: 'drop', extra: 1 }, { type: 'pickup', id: 4 }, { type: 'pickup', id: 'x' }] });
  assert.equal(c.slot, 'melee');
  assert.deepEqual(c.actions, [{ type: 'drop' }, { type: 'pickup', id: 4 }]);
});

test('snapshots carry the match state and the guns on the ground', () => {
  const g = new Game(YARD, { seed: 4 });
  const a = g.addPlayer({ name: 'A' });
  g.spawn(a);
  a.money = 16000;
  g.buy(a, 'ak47');
  g.kill(a, null, null, false, false);
  const drops = JSON.parse(JSON.stringify(packDrops(g.drops)));
  assert.equal(drops[0].w, 'ak47');
  assert.equal(drops[0].clip, undefined, 'others do not see the ammo');
  const m = JSON.parse(JSON.stringify(g.matchInfo()));
  assert.equal(m.state, 'live');
  assert.deepEqual(m.teamKills, { red: 0, blue: 0 });
  assert.ok('frozenUntil' in packOwn(a));
});

test('LagHistory rewinds 420 ms back so high-ping shots on moving targets register', () => {
  const g = new Game(YARD, { seed: 7 });
  const a = g.addPlayer({ name: 'A', team: 'ffa' });
  const b = g.addPlayer({ name: 'B', team: 'ffa' });
  g.spawn(a); g.spawn(b);
  a.pos = [0, 0, -6]; a.prevPos = [0, 0, -6]; a.yaw = 0; a.pitch = 0; a.frozenUntil = 0;
  b.pos = [0, 0, -14]; b.prevPos = [0, 0, -14]; b.yaw = Math.PI; b.frozenUntil = 0;
  a.money = 16000;
  g.buy(a, 'awp', true);
  a.deployEnd = a.nextAttack = 0;

  const history = new LagHistory();
  let shotViewTime = 0;
  g.lagComp = (shooter) => history.rewind(shooter, shotViewTime);

  // Record B standing right in A's sights at t = 0, then strafe B far off to the right for 420 ms.
  history.record(g);
  const seenAt = g.time;
  const ticks = Math.round(0.42 / TICK_DT);
  for (let i = 0; i < ticks; i++) {
    g.tick(new Map([
      [a.id, { ...emptyCmd(), yaw: 0, pitch: 0 }],
      [b.id, { ...emptyCmd(), side: 1, yaw: Math.PI, pitch: 0 }],
    ]));
    history.record(g);
  }
  const bLivePos = [...b.pos];
  assert.ok(Math.abs(bLivePos[0]) > 1.5, `B moved well clear of crosshair (${bLivePos[0].toFixed(2)} m)`);

  // A (with ~300 ms RTT + 120 ms interp) shoots at where B was 420 ms ago.
  shotViewTime = seenAt;
  g.tick(new Map([
    [a.id, { ...emptyCmd(), fire: true, yaw: 0, pitch: 0 }],
    [b.id, { ...emptyCmd(), side: 1, yaw: Math.PI, pitch: 0 }],
  ]));
  assert.ok(!b.alive || b.health < 100, '420 ms lag-compensated shot registered on moving target');
  assert.ok(Math.abs(b.pos[0] - bLivePos[0]) < 0.2, 'B was restored after the rewind trace');
});

test('server cmd queue blocks speedhacking and never invents phantom shots during outages', () => {
  const g = new Game(YARD, { seed: 8 });
  const a = g.addPlayer({ name: 'A', team: 'ffa' });
  g.spawn(a);
  a.pos = [0, 0, -6]; a.vel = [0, 0, 0]; a.yaw = 0; a.frozenUntil = 0;
  a.money = 16000;
  g.buy(a, 'ak47', true);
  a.deployEnd = a.nextAttack = 0;

  const c = createClientState();
  c.player = a;
  c.lastLife = a.life;

  // Flood 50 cmds in a single batch (attempting to speedhack).
  const flood = Array.from({ length: 50 }, () => ({ ...emptyCmd(), fwd: 1, fire: true, yaw: 0, pitch: 0 }));
  enqueueCmds(c, { seq: 50, cmds: flood });

  // Run 10 server ticks: client must execute at most 10 cmds (1 per server tick), never 50.
  for (let i = 0; i < 10; i++) {
    const step = nextStepsForClient(c, g.time + TICK_DT);
    g.tick(new Map([[a.id, step]]));
  }
  assert.equal(c.ack, 10, 'cannot execute more cmds than server ticks elapsed');

  // Now simulate a 500 ms outage (empty queue) after last cmd had fire: true.
  c.queue.length = 0;
  const clipBefore = a.weapons.primary.clip;
  g.drainEvents();
  for (let i = 0; i < MAX_CATCHUP_TICKS + 32; i++) {
    const step = nextStepsForClient(c, g.time + TICK_DT);
    g.tick(new Map([[a.id, step]]));
  }
  assert.equal(a.weapons.primary.clip, clipBefore, 'outage never invents phantom shots');
  assert.equal(g.drainEvents().filter((e) => e.type === 'shot').length, 0);
  // Debt must be capped at MAX_CATCHUP_TICKS.
  assert.ok(g.time - c.cmdTime <= (MAX_CATCHUP_TICKS + 0.5) * TICK_DT);
});

test('regions, official rooms, custom room ids, and region-aware pickRoom', () => {
  assert.equal(REGIONS.length, 4);
  assert.equal(OFFICIAL_ROOMS.length, 12);
  assert.equal(cleanRegion('wnam'), 'wnam');
  assert.equal(cleanRegion('bogus'), 'enam');

  // Legacy unprefixed public rooms map to US East; prefixed rooms map to their region.
  assert.equal(publicRoomId('ffa', 'enam'), 'public');
  assert.equal(publicRoomId('teams', 'enam'), 'public-teams');
  assert.equal(publicRoomId('ffa', 'wnam'), 'wnam-public');
  assert.equal(publicRoomId('teams', 'apac'), 'apac-public-teams');
  assert.equal(roomRegion('public'), 'enam');
  assert.equal(roomRegion('wnam-public-teams'), 'wnam');
  assert.equal(roomRegion('apac-a1b2c3d4-gungame'), 'apac');
  assert.equal(roomMode('apac-a1b2c3d4-gungame'), 'gungame');

  // Custom room IDs embed both region and mode cleanly.
  const id = makeCustomRoomId('wnam', 'teams', 'ab12cd34');
  assert.equal(id, 'wnam-ab12cd34-teams');
  assert.equal(roomRegion(id), 'wnam');
  assert.equal(roomMode(id), 'teams');

  // Region-aware pickRoom stays within the chosen region.
  assert.equal(pickRoom('ffa', { 'wnam-public': 0, 'wnam-public-teams': 3 }, 'wnam'), 'wnam-public-teams');
  assert.equal(pickRoom('ffa', { 'wnam-public': 1, 'wnam-public-teams': 5 }, 'wnam'), 'wnam-public');

  // Server name sanitization strips markup and caps length.
  assert.equal(cleanServerName('<script>NYC + China!</script>'), 'scriptNYC + China!/script');
  assert.equal(cleanServerName('   '), 'Custom Server');
  assert.ok(cleanServerName('x'.repeat(60)).length <= 28);
});
