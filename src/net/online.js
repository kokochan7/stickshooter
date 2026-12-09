// Browser side of online play. The local Game becomes a mirror of the room's
// Durable Object:
// - our own player is predicted: every 120 Hz tick we run Game.moveStep with
//   the cmd we just sent, and when a snapshot arrives we take the server's
//   state and replay the cmds it hasn't consumed yet;
// - everyone else is drawn INTERP_DELAY in the past, interpolated between
//   the two snapshots around that time;
// - our own gun is predicted too (CS 1.6's client weapon prediction): the
//   shot, its tracer and impacts, the recoil and the ammo happen the moment
//   we click, using the same per-shot random seed the server uses, so the
//   spread lands in the same place on both;
// - hits and kills come from server events, so the server decides every hit
//   (with lag compensation, see worker/room.js).
import { SEND_EVERY, INTERP_DELAY, MAX_INTERP_DELAY, DEFAULT_ROOM, PROTOCOL_VERSION, cleanChat, cleanName } from './protocol.js';
import { applyObjectiveInfo } from '../sim/objective.js';
import { TICK_DT } from '../sim/constants.js';
import { emptyWeapons } from '../sim/game.js';

const PING_EVERY = 2000;
// Our own events the browser predicts. The server's copies are dropped when
// they match one we already showed.
const PREDICTED = new Set(['shot', 'dry', 'deploy', 'reload', 'reloaded', 'shell', 'zoom', 'burstMode', 'silencerStart', 'silencer']);
// A prediction the server hasn't confirmed after this long never will be.
const PREDICT_EXPIRE = 1500;

// { rooms: { [room]: humans }, maps: { [room]: map id } } for the quick play
// rooms in `region`, or null if the server can't say.
export async function fetchRoomCounts(region = null) {
  try {
    const q = region ? `?region=${encodeURIComponent(region)}` : '';
    const res = await fetch(`/api/rooms${q}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const j = await res.json();
    return { rooms: j.rooms ?? {}, maps: j.maps ?? {}, region: j.region ?? null };
  } catch {
    return null;
  }
}

// Live list of official + custom servers for the Server Browser.
export async function fetchServers() {
  try {
    const res = await fetch('/api/servers', { cache: 'no-store' });
    if (!res.ok) return null;
    const j = await res.json();
    return { servers: j.servers ?? [], regions: j.regions ?? [] };
  } catch {
    return null;
  }
}

// Create a custom server in the chosen region. Returns { server } or { error }.
export async function createServer(opts) {
  try {
    const res = await fetch('/api/servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(opts),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) return { error: j.error || 'Could not create server' };
    return { server: j.server };
  } catch {
    return { error: 'Could not reach the server' };
  }
}

// Measure live RTT (ms) to a region's Durable Object. Two back-to-back probes
// so the first wakes/warms the connection and the second reflects steady RTT.
export async function pingRegion(region) {
  try {
    const url = `/api/ping/${encodeURIComponent(region)}`;
    const first = await fetch(url, { cache: 'no-store' });
    if (!first.ok) return null;
    const t0 = performance.now();
    const second = await fetch(url, { cache: 'no-store' });
    if (!second.ok) return null;
    return Math.round(performance.now() - t0);
  } catch {
    return null;
  }
}

export function roomUrl(room = DEFAULT_ROOM) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/ws/${encodeURIComponent(room)}`;
}

function lerp(a, b, t) { return a + (b - a) * t; }
function lerpAngle(a, b, t) {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

export class OnlineSession {
  // onMap(mapId) runs before onWelcome when the room plays another map.
  // onAdmin({ ok, lines, auth }) gets admin console replies.
  // onChat({ id, name, team, text }) gets room chat broadcasts.
  // onVoice(arrayBuffer) gets binary voice frames from other players.
  constructor(game, { url, name, map, weaponFilter = 'all', winLimit = null, onWelcome, onClose, onRemove, onMap, onAdmin, onChat, onVoice }) {
    this.game = game;
    this.name = cleanName(name);
    this.onMap = onMap;
    this.onAdmin = onAdmin;
    this.onChat = onChat;
    this.onVoice = onVoice;
    this.onWelcome = onWelcome;
    this.onClose = onClose;
    this.onRemove = onRemove; // (playerId) => void, to drop its view
    this.myId = null;
    this.me = null;
    this.room = null;
    this.roomName = null;
    this.region = null;
    this.seq = 0;
    this.pending = []; // cmds sent but not yet consumed by the server
    this.outbox = [];
    this.snaps = []; // { time, players: Map<id, state> } for interpolation
    this.events = [];
    this.offset = null; // server time - local time
    this.rtt = 0;
    this.closed = false;
    // Server time our newest cmd will run at (our own gun's clock).
    this.predTime = 0;
    this.predicted = []; // { type, weapon, at } shown locally, not yet confirmed
    // Adaptive remote-player interpolation delay: starts at INTERP_DELAY (100 ms)
    // and widens smoothly under jitter / TCP stalls so players don't freeze/warp.
    this.interpDelay = INTERP_DELAY;
    this.targetInterp = INTERP_DELAY;
    this.lastInterpAt = null;
    this.stallMisses = 0;
    // Visual reconciliation offset smoothed toward zero over ~80 ms.
    this.posError = [0, 0, 0];

    this.ws = new WebSocket(url);
    this.ws.binaryType = 'arraybuffer';
    this.ws.onopen = () => this.send({ t: 'hello', v: PROTOCOL_VERSION, name: this.name, map, weapons: weaponFilter, winLimit });
    this.ws.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) { this.onVoice?.(e.data); return; }
      this.receive(JSON.parse(e.data));
    };
    this.ws.onclose = (e) => this.finish(e.reason || (this.myId ? 'Disconnected' : 'Could not reach the server'));
    this.pinger = setInterval(() => this.send({ t: 'ping', c: performance.now() }), PING_EVERY);
  }

  get ready() { return this.me !== null; }

  send(msg) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  sendVoice(bytes) {
    if (this.ws.readyState === WebSocket.OPEN && bytes) this.ws.send(bytes);
  }

  sendChat(text) {
    const clean = cleanChat(text);
    if (clean) this.send({ t: 'chat', text: clean });
  }

  setName(name) {
    const clean = cleanName(name);
    if (clean === this.name) return;
    this.name = clean;
    if (this.me) this.me.name = clean;
    this.send({ t: 'name', name: clean });
  }

  close() {
    this.closed = true;
    clearInterval(this.pinger);
    this.ws.onclose = null;
    this.ws.close();
  }

  finish(reason) {
    if (this.closed) return;
    this.close();
    this.onClose?.(reason);
  }

  // Our best guess of the server's clock right now.
  serverTime() {
    return performance.now() / 1000 + (this.offset ?? 0);
  }

  viewTime() {
    return this.serverTime() - this.interpDelay;
  }

  receive(msg) {
    switch (msg.t) {
      case 'welcome':
        this.myId = msg.id;
        this.room = msg.room ?? this.room;
        this.roomName = msg.roomName ?? this.roomName;
        this.region = msg.region ?? this.region;
        this.onMap?.(msg.map);
        this.game.setMode(msg.mode ?? 'ffa');
        this.game.setWeaponFilter(msg.weapons ?? 'all');
        this.game.setWinLimit(msg.winLimit ?? null);
        this.syncClock(msg.time);
        break;
      case 'snap':
        this.applySnapshot(msg);
        break;
      case 'map':
        // An admin changed the map; the room restarts the match on it.
        this.onMap?.(msg.map);
        this.snaps = [];
        this.posError = [0, 0, 0];
        break;
      case 'admin':
        this.onAdmin?.(msg);
        break;
      case 'chat':
        this.onChat?.(msg);
        break;
      case 'pong':
        this.rtt = performance.now() - msg.c;
        break;
      case 'full':
        this.finish('That room is full');
        break;
    }
  }

  syncClock(serverTime) {
    const sample = serverTime - performance.now() / 1000;
    if (this.offset === null || Math.abs(sample - this.offset) > 1.5) {
      // First sync, tab resumed from background, or map clock reset.
      this.offset = sample;
      this.stallMisses = 0;
      return;
    }
    const lateness = this.offset - sample;
    if (lateness > 0) {
      // Snapshot arrived later than our baseline: widen the interpolation
      // target instead of hard-snapping the clock backward on a TCP stall.
      const want = Math.min(MAX_INTERP_DELAY, Math.max(INTERP_DELAY, INTERP_DELAY + lateness + 0.03));
      if (want > this.targetInterp) this.targetInterp = lerp(this.targetInterp, want, 0.35);
      if (lateness > 0.5 && ++this.stallMisses >= 6) {
        this.offset = lerp(this.offset, sample, 0.25);
      } else {
        this.offset = lerp(this.offset, sample, 0.02);
      }
    } else {
      // Lower-latency packet: ease toward the cleaner clock smoothly when close
      // so remote players don't micro-skip forward on a fast packet.
      this.stallMisses = 0;
      this.offset = lateness > -0.08 ? lerp(this.offset, sample, 0.25) : sample;
    }
  }

  mirror(state) {
    // Mirror players use the server's id; addPlayer just gives us a fully
    // formed player object to fill in.
    const p = this.game.addPlayer({ name: state.name, team: state.team, isBot: state.isBot });
    p.id = state.id;
    return p;
  }

  applySnapshot(msg) {
    const g = this.game;
    this.syncClock(msg.time);

    // Roster: add newcomers, drop leavers.
    const seen = new Set();
    for (const s of msg.players) {
      seen.add(s.id);
      if (!g.getPlayer(s.id)) this.mirror(s);
    }
    for (const p of [...g.players]) {
      if (!seen.has(p.id)) { g.removePlayer(p.id); this.onRemove?.(p.id); }
    }

    // Others: everything but position comes straight from the snapshot.
    const states = new Map();
    for (const s of msg.players) {
      states.set(s.id, s);
      if (s.id === this.myId) continue;
      const p = g.getPlayer(s.id);
      p.name = s.name; p.team = s.team; p.alive = s.alive; p.health = s.health;
      p.kills = s.kills; p.deaths = s.deaths; p.headshots = s.headshots;
      p.onGround = s.onGround; p.ducked = s.ducked; p.reloading = s.reloading; p.zoom = s.zoom; p.spin = s.spin;
      p.active = s.active; p.swimming = s.swimming;
      p.weapons = { ...emptyWeapons(), [s.active]: s.weapon ? { id: s.weapon, clip: 0, reserve: 0, silenced: !!s.silenced } : null };
    }
    if (msg.match) {
      const { teamKills, ...match } = msg.match;
      g.match = match;
      g.teamKills = teamKills;
    }
    if ('obj' in msg) applyObjectiveInfo(g, msg.obj);
    if (msg.drops) {
      g.drops = msg.drops.map((d) => ({
        id: d.id, weapon: { id: d.w, clip: 0, reserve: 0 }, pos: d.pos, yaw: d.yaw, expiresAt: d.exp,
        rest: true, vel: [0, 0, 0], noPickup: { pid: 0, until: 0 },
      }));
    }
    if (msg.nades) {
      // Drawn from the snapshot and carried forward between them (stepNades).
      const old = new Map(g.nades.map((n) => [n.id, n]));
      g.nades = msg.nades.map((n) => {
        const o = old.get(n.id);
        return { id: n.id, weapon: n.w, pos: [...n.pos], prevPos: o ? o.pos : [...n.pos], vel: [...n.vel], rest: n.rest };
      });
    }
    if (msg.smokes) g.smokes = msg.smokes;
    this.snaps.push({ time: msg.time, players: states });
    g.collideStates = states;
    while (this.snaps.length > 2 && this.snaps[1].time < this.viewTime() - 0.5) this.snaps.shift();

    // Us: take the server's word, then replay what it hasn't seen yet.
    const me = g.getPlayer(this.myId);
    if (me) {
      const wasReady = this.me !== null;
      const oldPos = wasReady ? [me.pos[0], me.pos[1], me.pos[2]] : null;
      const oldLife = me.life;
      const savedStep = me.stepOffset;
      const savedPrevStep = me.prevStepOffset ?? me.stepOffset;
      const savedPrevY = me.prevPos[1];
      this.me = me;
      Object.assign(me, msg.me);
      me.stepOffset = savedStep;
      me.prevStepOffset = savedPrevStep;
      this.pending = this.pending.filter((c) => c.seq > msg.ack);
      // The snapshot is the state right after the acked cmd ran at ackTime
      // (or msg.time when caught up); each later cmd runs one tick after.
      let t = msg.ackTime ?? msg.time;
      const savedTime = g.time;
      for (const c of this.pending) {
        t += TICK_DT;
        if (!me.alive) continue;
        g.time = t;
        g.moveStep(me, c.cmd);
        this.stepWeapon(me, c.cmd, t, false);
      }
      g.time = savedTime;
      me.stepOffset = savedStep;
      me.prevStepOffset = savedPrevStep;
      me.prevPos[1] = savedPrevY;
      this.predTime = t;
      if (!wasReady) {
        me.prevPos = [...me.pos];
        me.stepOffset = 0;
        me.prevStepOffset = 0;
        this.posError = [0, 0, 0];
        this.onWelcome?.(me);
      } else if (me.alive && me.life === oldLife) {
        const dx = oldPos[0] - me.pos[0];
        const dy = oldPos[1] - me.pos[1];
        const dz = oldPos[2] - me.pos[2];
        const err = Math.hypot(dx, dy, dz);
        if (err > 0.002 && err < 2.5) {
          // Keep prevPos continuous across the correction and ease the visual
          // error offset out over ~80 ms instead of snapping the camera.
          me.prevPos[0] -= dx; me.prevPos[1] -= dy; me.prevPos[2] -= dz;
          this.posError[0] += dx; this.posError[1] += dy; this.posError[2] += dz;
          const total = Math.hypot(this.posError[0], this.posError[1], this.posError[2]);
          if (total > 2.5) {
            const s = 2.5 / total;
            this.posError[0] *= s; this.posError[1] *= s; this.posError[2] *= s;
          }
        } else if (err >= 2.5) {
          me.prevPos = [...me.pos];
          me.stepOffset = 0;
          me.prevStepOffset = 0;
          this.posError = [0, 0, 0];
        }
      } else {
        me.prevPos = [...me.pos];
        me.stepOffset = 0;
        me.prevStepOffset = 0;
        this.posError = [0, 0, 0];
      }
    }

    const now = performance.now();
    this.predicted = this.predicted.filter((x) => now - x.at < PREDICT_EXPIRE);
    for (const e of msg.events) {
      if (e.pid === this.myId && PREDICTED.has(e.type)) {
        const i = this.predicted.findIndex((x) => x.type === e.type && x.weapon === e.weapon);
        if (i >= 0) { this.predicted.splice(i, 1); continue; }
      }
      this.events.push(e);
    }
  }

  // Run our gun for one cmd at server time t. live: a new cmd, so show what
  // happens (shots, sounds); otherwise we're replaying after a snapshot and
  // only the state needs to catch up.
  stepWeapon(me, cmd, t, live) {
    const g = this.game;
    const saved = g.time;
    g.time = t;
    g.predicting = true;
    g.replaying = !live;
    const n = g.events.length;
    g.updateWeapon(me, g.frozen(me) ? { ...cmd, fire: false, alt: false } : cmd, TICK_DT);
    g.predicting = g.replaying = false;
    g.time = saved;
    if (!live) return;
    const now = performance.now();
    for (const e of g.events.splice(n)) {
      if (!PREDICTED.has(e.type)) continue;
      this.predicted.push({ type: e.type, weapon: e.weapon, at: now });
      this.events.push(e);
    }
  }

  // One 120 Hz client tick: predict ourselves and queue the cmd for the server.
  tick(cmd) {
    const me = this.me;
    if (!me) return;
    const seq = ++this.seq;
    // What we're looking at as we make this cmd; the server rewinds everyone
    // to it when this cmd fires.
    cmd.vt = this.viewTime();
    this.pending.push({ seq, cmd });
    this.outbox.push(cmd);
    me.prevPos[0] = me.pos[0]; me.prevPos[1] = me.pos[1]; me.prevPos[2] = me.pos[2];
    me.prevPunch[0] = me.punch[0]; me.prevPunch[1] = me.punch[1];
    me.prevDuck = me.duckAmount;
    me.prevStepOffset = me.stepOffset;
    this.predTime += TICK_DT;
    if (me.alive) {
      const savedTime = this.game.time;
      this.game.time = this.predTime;
      this.game.moveStep(me, cmd);
      this.game.time = savedTime;
      this.stepWeapon(me, cmd, this.predTime, true);
    }
    if (this.outbox.length >= SEND_EVERY) {
      this.send({ t: 'cmds', seq, vt: this.viewTime(), cmds: this.outbox });
      this.outbox = [];
    }
    if (this.pending.length > 256) this.pending.splice(0, this.pending.length - 256);
  }

  // Place remote players at viewTime(). Call once per rendered frame.
  interpolate() {
    const now = performance.now() / 1000;
    const dt = this.lastInterpAt === null ? 0 : Math.min(0.1, Math.max(0, now - this.lastInterpAt));
    this.lastInterpAt = now;
    if (dt > 0) {
      // Smoothly decay visual reconciliation error (~80 ms time constant).
      const decay = Math.exp(-dt / 0.08);
      this.posError[0] *= decay; this.posError[1] *= decay; this.posError[2] *= decay;
      if (Math.hypot(this.posError[0], this.posError[1], this.posError[2]) < 1e-4) {
        this.posError[0] = this.posError[1] = this.posError[2] = 0;
      }
      // Slowly relax the adaptive interpolation target back toward baseline.
      this.targetInterp = Math.max(INTERP_DELAY, this.targetInterp - dt * 0.015);
      // Slew interpDelay monotonically so viewTime() never moves backward:
      // growing at <= 0.35 s/s keeps d(viewTime)/dt >= 0.65 > 0.
      if (this.interpDelay < this.targetInterp) {
        this.interpDelay = Math.min(this.targetInterp, this.interpDelay + dt * 0.35);
      } else if (this.interpDelay > this.targetInterp) {
        this.interpDelay = Math.max(this.targetInterp, this.interpDelay - dt * 0.02);
      }
    }
    const snaps = this.snaps;
    if (!snaps.length) return;
    const t = this.viewTime();
    const newest = snaps[snaps.length - 1].time;
    if (t > newest + 0.005) {
      const shortage = t - newest;
      this.targetInterp = Math.min(MAX_INTERP_DELAY, Math.max(this.targetInterp, this.interpDelay + shortage + 0.03));
    }
    let a = snaps[0], b = snaps[0];
    for (let i = 0; i < snaps.length; i++) {
      if (snaps[i].time <= t) a = snaps[i];
      if (snaps[i].time >= t) { b = snaps[i]; break; }
      b = snaps[i];
    }
    const f = b.time > a.time ? Math.max(0, Math.min(1, (t - a.time) / (b.time - a.time))) : 1;
    // If viewTime briefly outruns the newest snapshot due to network jitter,
    // carry moving remote players forward along velocity for up to 45 ms
    // instead of micro-freezing them for 1-2 frames.
    const extra = t > newest ? Math.min(0.045, t - newest) : 0;
    for (const p of this.game.players) {
      if (p.id === this.myId) continue;
      const sa = a.players.get(p.id) ?? b.players.get(p.id);
      const sb = b.players.get(p.id) ?? sa;
      if (!sa) continue;
      // Don't slide someone across the map when they respawn or a round restarts.
      const jumped = sa.alive !== sb.alive || Math.hypot(sa.pos[0] - sb.pos[0], sa.pos[2] - sb.pos[2]) > 4;
      const k = jumped ? 1 : f;
      const vx = lerp(sa.vel[0], sb.vel[0], k);
      const vy = lerp(sa.vel[1], sb.vel[1], k);
      const vz = lerp(sa.vel[2], sb.vel[2], k);
      const ext = !jumped && sb.alive ? extra : 0;
      const x = lerp(sa.pos[0], sb.pos[0], k) + vx * ext;
      const y = lerp(sa.pos[1], sb.pos[1], k) + (sb.onGround ? 0 : vy * ext);
      const z = lerp(sa.pos[2], sb.pos[2], k) + vz * ext;
      p.pos[0] = x; p.pos[1] = y; p.pos[2] = z;
      p.prevPos[0] = x; p.prevPos[1] = y; p.prevPos[2] = z;
      p.vel[0] = vx; p.vel[1] = vy; p.vel[2] = vz;
      p.yaw = lerpAngle(sa.yaw, sb.yaw, k);
      p.pitch = lerp(sa.pitch, sb.pitch, k);
      p.duckAmount = lerp(sa.duckAmount, sb.duckAmount, k);
      p.prevDuck = p.duckAmount;
    }
  }

  drainEvents() {
    const e = this.events;
    this.events = [];
    return e;
  }
}
