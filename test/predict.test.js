// Online gun prediction: the browser fires its own shots right away and must
// land them exactly where the server does.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Game, emptyCmd } from '../src/sim/game.js';
import { WEAPONS } from '../src/sim/weapons.js';
import { RECOIL_SCALE, TICK_DT } from '../src/sim/constants.js';
import { OnlineSession } from '../src/net/online.js';
import { packOwn, packOther, sanitizeCmd, INTERP_DELAY, MAX_INTERP_DELAY } from '../src/net/protocol.js';
import { createClientState, enqueueCmds, nextStepsForClient } from '../src/net/server.js';
import { YARD } from '../src/maps/yard.js';

const json = (x) => JSON.parse(JSON.stringify(x));
// Sessions ping on a timer; close them all so the test run can exit.
const sessions = [];
after(() => { for (const n of sessions) n.close(); });

function setup(gun = 'ak47') {
  const server = new Game(YARD, { seed: 1 });
  const a = server.addPlayer({ name: 'A' });
  const b = server.addPlayer({ name: 'B' });
  server.spawn(a); server.spawn(b);
  a.pos = [0, 0, -6]; a.vel = [0, 0, 0]; a.yaw = 0; a.pitch = 0; a.frozenUntil = 0;
  b.pos = [0, 0, -16]; b.yaw = Math.PI; b.frozenUntil = 0; b.health = 1e6;
  a.money = 16000;
  server.buy(a, gun, true);
  a.deployEnd = a.nextAttack = 0;
  server.drainEvents();

  const sent = [];
  globalThis.WebSocket = class {
    static OPEN = 1;
    constructor() { this.readyState = 1; }
    send(m) { sent.push(JSON.parse(m)); }
    close() {}
  };
  const client = new Game(YARD, { seed: 99 });
  const net = new OnlineSession(client, { url: 'ws://test', name: 'A' });
  sessions.push(net);
  net.receive({ t: 'welcome', id: a.id, mode: 'ffa', map: 'yard', time: server.time });
  const snap = (ack, events, ackTime = server.time) => json({
    t: 'snap', time: server.time, ack, ackTime, me: packOwn(a), players: server.players.map(packOther),
    events, match: server.matchInfo(), drops: [], nades: [], obj: null,
  });
  net.receive(snap(0, []));
  net.interpolate();
  return { server, a, b, net, snap, sent };
}

// Runs fire for ticks [from, to) with the server LAG ticks behind the client.
function play({ server, a, net, snap }, { ticks = 220, from = 10, to = 150, lag = 12, yaw = (i) => 0, fire = (i) => i >= from && i < to }) {
  const inFlight = [];
  const serverShots = [];
  const clientShots = [];
  let ack = 0, events = [];
  for (let i = 0; i < ticks; i++) {
    const cmd = { ...emptyCmd(), fire: fire(i), yaw: yaw(i), pitch: 0 };
    net.tick(cmd);
    inFlight.push({ seq: net.seq, cmd: sanitizeCmd(json(cmd)) });
    if (inFlight.length > lag) {
      const c = inFlight.shift();
      server.tick(new Map([[a.id, c.cmd]]));
      ack = c.seq;
      for (const e of server.drainEvents()) { events.push(e); if (e.type === 'shot') serverShots.push(e); }
    }
    if (i % 4 === 3) { net.receive(snap(ack, events)); events = []; }
    net.interpolate();
    for (const e of net.drainEvents()) if (e.type === 'shot') clientShots.push(e);
  }
  while (inFlight.length) {
    const c = inFlight.shift();
    server.tick(new Map([[a.id, c.cmd]]));
    for (const e of server.drainEvents()) if (e.type === 'shot') serverShots.push(e);
  }
  return { serverShots, clientShots };
}

test('predicted shots go exactly where the server puts them', () => {
  const s = setup();
  const { serverShots, clientShots } = play(s, { yaw: (i) => Math.sin(i / 9) * 0.05 });
  assert.ok(serverShots.length >= 10, `server fired ${serverShots.length}`);
  assert.equal(clientShots.length, serverShots.length, 'one predicted shot per real shot, and the server copies are dropped');
  for (let i = 0; i < serverShots.length; i++) {
    for (let k = 0; k < 3; k++) {
      assert.ok(Math.abs(clientShots[i].ends[0][k] - serverShots[i].ends[0][k]) < 1e-6, `shot ${i} lands in the same spot`);
    }
  }
  assert.equal(s.net.me.weapons.primary.clip, s.a.weapons.primary.clip);
  assert.ok(Math.abs(s.net.me.punch[0] - s.a.punch[0]) < 1e-9, 'recoil matches the server');
});

test('high-ping (250 ms) AK47 and shotgun sprays stay synced across snapshot replays', () => {
  for (const gun of ['ak47', 'autoshotgun']) {
    const s = setup(gun);
    const { serverShots, clientShots } = play(s, { ticks: 320, from: 10, to: 220, lag: 32, yaw: () => 0.35 });
    assert.ok(serverShots.length >= 4, `${gun}: server fired ${serverShots.length}`);
    assert.equal(clientShots.length, serverShots.length, `${gun}: no duplicate or missing shots`);
    for (let i = 0; i < serverShots.length; i++) {
      for (let p = 0; p < serverShots[i].ends.length; p++) {
        for (let k = 0; k < 3; k++) {
          assert.ok(Math.abs(clientShots[i].ends[p][k] - serverShots[i].ends[p][k]) < 1e-6, `${gun} shot ${i} pellet ${p} matches server`);
        }
      }
    }
    assert.equal(s.net.me.recoilDir, s.a.recoilDir, `${gun}: recoilDir matches server`);
    assert.ok(Math.abs(s.net.me.punch[0] - s.a.punch[0]) < 1e-9, `${gun}: vertical punch matches server`);
    assert.ok(Math.abs(s.net.me.punch[1] - s.a.punch[1]) < 1e-9, `${gun}: horizontal punch matches server`);
  }
});

test('mid-spray movement through a 180 ms TCP stall causes zero rubber-banding and exact spray', () => {
  const s = setup('ak47');
  const { server, a, net, snap, sent } = s;
  const c = createClientState();
  c.player = a;

  const wire = []; // FIFO TCP delivery queue: { deliverAt, msg }
  const serverShots = [], clientShots = [];
  let events = [];
  let maxPosErr = 0;

  for (let tick = 0; tick < 360; tick++) {
    // Move + spray; trigger a 23-tick (~180 ms) TCP stall mid-spray (ticks 90..112).
    const cmd = {
      ...emptyCmd(),
      fwd: tick < 200 ? 1 : 0,
      side: tick >= 60 && tick < 160 ? 1 : 0,
      fire: tick >= 20 && tick < 220,
      yaw: Math.sin(tick / 20) * 0.04,
      pitch: 0,
    };
    const sentBefore = sent.length;
    net.tick(cmd);
    for (let m = sentBefore; m < sent.length; m++) {
      const msg = sent[m];
      if (msg.t !== 'cmds') continue;
      // 16 ticks one-way (~125 ms) + 23-tick TCP retransmit stall during 90..112.
      const baseDeliver = tick + 16;
      const deliverAt = tick >= 90 && tick <= 112 ? 113 + 16 : baseDeliver;
      wire.push({ deliverAt, msg });
    }

    // FIFO delivery (WebSocket runs over TCP).
    while (wire.length && wire[0].deliverAt <= tick) enqueueCmds(c, wire.shift().msg);

    const nextTime = server.time + TICK_DT;
    const step = nextStepsForClient(c, nextTime);
    server.tick(new Map([[a.id, step]]));
    for (const e of server.drainEvents()) {
      events.push(e);
      if (e.type === 'shot') serverShots.push(e);
    }

    if (tick % 4 === 3) {
      const beforePos = [...net.me.pos];
      net.receive(snap(c.ack, events, c.cmdTime));
      events = [];
      const err = Math.hypot(beforePos[0] - net.me.pos[0], beforePos[1] - net.me.pos[1], beforePos[2] - net.me.pos[2]);
      if (err > maxPosErr) maxPosErr = err;
    }
    net.interpolate();
    for (const e of net.drainEvents()) if (e.type === 'shot') clientShots.push(e);
  }

  assert.ok(serverShots.length >= 15, `server fired ${serverShots.length}`);
  assert.equal(clientShots.length, serverShots.length, 'no phantom or dropped shots across TCP stall');
  assert.ok(maxPosErr < 1e-6, `zero rubber-banding across 180 ms stall (got ${maxPosErr})`);
  for (let i = 0; i < serverShots.length; i++) {
    for (let k = 0; k < 3; k++) {
      assert.ok(Math.abs(clientShots[i].ends[0][k] - serverShots[i].ends[0][k]) < 1e-6, `shot ${i} matches server across stall`);
    }
  }
});

test('tapping a pistol predicts one shot per click, no extras', () => {
  const s = setup('deagle');
  const { serverShots, clientShots } = play(s, { lag: 9, fire: (i) => i > 5 && i % 33 < 2 });
  assert.ok(serverShots.length >= 5, `server fired ${serverShots.length}`);
  assert.equal(clientShots.length, serverShots.length);
  for (let i = 0; i < serverShots.length; i++) assert.deepEqual(clientShots[i].ends, serverShots[i].ends);
});

test('prediction never deals damage; only the server does', () => {
  const s = setup();
  const before = s.net.game.getPlayer(s.b.id).health;
  play(s, {});
  assert.equal(s.net.game.getPlayer(s.b.id).health, s.b.health, 'client health comes from the server');
  assert.ok(s.b.health < 1e6, 'the server registered hits');
  assert.ok(before >= 0);
});

test('reconciliation smooths small corrections into posError instead of snapping', () => {
  const s = setup();
  const { server, a, net, snap } = s;
  // Server nudges the player by 0.25 m (e.g. after a player bump or tagging).
  a.pos[0] += 0.25;
  net.receive(snap(0, []));
  assert.ok(Math.abs(net.posError[0] + 0.25) < 1e-6, 'visual offset absorbs the correction');
  // Simulate 100 ms passing so posError decays smoothly toward 0.
  net.lastInterpAt = performance.now() / 1000 - 0.1;
  net.interpolate();
  assert.ok(Math.abs(net.posError[0]) < 0.1, 'posError decays over 100 ms');
});

test('syncClock resists a 600 ms TCP stall without snapping and widens adaptive interp', () => {
  const s = setup();
  const { net } = s;
  const baseOffset = net.offset;
  // Simulate a snapshot arriving 600 ms late.
  net.syncClock(net.serverTime() - 0.6);
  assert.ok(Math.abs(net.offset - baseOffset) < 0.05, 'single 600 ms stall does not hard-snap offset');
  assert.ok(net.targetInterp > INTERP_DELAY && net.targetInterp <= MAX_INTERP_DELAY, 'targetInterp widens smoothly');
});

test('cmds carry the view time the server lag compensates to', () => {
  const s = setup();
  s.net.tick({ ...emptyCmd(), yaw: 0, pitch: 0 });
  s.net.tick({ ...emptyCmd(), yaw: 0, pitch: 0 });
  const c = sanitizeCmd(json(s.net.pending.at(-1).cmd));
  assert.ok(Number.isFinite(c.vt));
  assert.equal(sanitizeCmd({}).vt, null);
});

test('CS 1.6 rounds the spray accuracy down: the first AK bullets stay tight', () => {
  const g = new Game(YARD, { seed: 3 });
  const p = g.addPlayer({ name: 'p' });
  const acc = (n) => { p.shotsFired = n; return g.rifleAccuracy(p, WEAPONS.ak47.accuracy); };
  assert.equal(acc(0), 0.2);
  for (let n = 1; n <= 5; n++) assert.equal(acc(n), 0.35, `shot ${n + 1}`);
  assert.equal(acc(6), 1.25);
  // The MP5 divides by 220.1 and grows smoothly.
  p.shotsFired = 3;
  assert.ok(Math.abs(g.rifleAccuracy(p, WEAPONS.mp5.accuracy) - (9 / 220.1 + 0.45)) < 1e-12);
});

test('getting shot flinches your aim like CS 1.6, without stacking', () => {
  const g = new Game(YARD, { seed: 5 });
  const v = g.addPlayer({ name: 'v' });
  g.spawn(v); v.frozenUntil = 0; v.health = 1e6;
  v.punch = [0, 0];
  g.damage(v, null, 36, 'chest', [0, 1, 0], WEAPONS.ak47, false, [0, 0, -1]);
  assert.ok(Math.abs(v.punch[0] - 3.6) < 1e-9);
  g.damage(v, null, 36, 'chest', [0, 1, 0], WEAPONS.ak47, false, [0, 0, -1]);
  assert.ok(Math.abs(v.punch[0] - 3.6) < 1e-9, 'a second hit does not add to it');
  g.damage(v, null, 100, 'stomach', [0, 1, 0], WEAPONS.awp, false, [0, 0, -1]);
  assert.equal(v.punch[0], 4, 'capped at 4 degrees for the body');
  v.punch = [0, 0];
  g.damage(v, null, 36, 'leg', [0, 1, 0], WEAPONS.ak47, false, [0, 0, -1]);
  assert.equal(v.punch[0], 0, 'leg hits do not flinch');
  assert.ok(RECOIL_SCALE > 0);
});
