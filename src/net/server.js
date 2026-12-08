// Server-side netcode helpers shared by the Durable Object (worker/room.js)
// and the Node test suite:
// - Per-client command queue with a small jitter buffer and tick-credit
//   catch-up so network jitter and TCP retransmit stalls don't cause
//   rubber-banding, dropped clicks, or phantom shots, while keeping a strict
//   anti-cheat cap (a client can never simulate faster than the server clock).
// - Lag-compensation history buffer and hitbox rewind.
import { TICK_DT } from '../sim/constants.js';
import { emptyCmd } from '../sim/game.js';
import { MAX_LAG_COMP, sanitizeCmd } from './protocol.js';

// Max queued cmds per client before trimming oldest (64 ticks = 500 ms, enough
// to absorb a trans-Pacific TCP retransmit burst without dropping cmds).
export const MAX_QUEUE = 64;
// Initial jitter buffer before draining (3 ticks ≈ 23 ms). Absorbs 60 Hz
// browser frame cadence and coarse Worker setInterval jitter so low-ping
// clients don't starve.
export const QUEUE_PRIME = 3;
// If the queue stays above this while fully caught up (no tick debt), the
// client clock is drifting fast; trim one cmd gently to cap added latency.
export const QUEUE_SOFT_CAP = 12; // ~94 ms
const EXCESS_TICKS_TO_TRIM = 16; // sustained for 125 ms before trimming one
// Max ticks a stalled client can pause and later catch up on (32 ticks = 250 ms).
// Beyond this, the server steps idle (no fire/move) so lagged-out players don't
// float frozen in mid-air or bank unbounded bursts.
export const MAX_CATCHUP_TICKS = 32;
// Max cmds executed for one player on a single server tick while catching up.
export const MAX_STEPS_PER_TICK = 4;

const HISTORY = Math.ceil(MAX_LAG_COMP / TICK_DT) + 2;

export function createClientState() {
  return {
    player: null,
    queue: [],
    last: emptyCmd(),
    ack: 0,
    viewTime: 0,
    adminFails: 0,
    primed: false,
    primeWait: 0,
    cmdTime: null,
    lastLife: 0,
    excessTicks: 0,
  };
}

export function enqueueCmds(c, msg) {
  if (!Array.isArray(msg.cmds) || !msg.cmds.length) return;
  const cmds = msg.cmds.slice(-MAX_QUEUE);
  const firstSeq = (msg.seq | 0) - cmds.length + 1;
  let lastSeq = c.queue.length ? c.queue[c.queue.length - 1].seq : c.ack;
  for (let i = 0; i < cmds.length; i++) {
    const seq = firstSeq + i;
    if (seq > lastSeq) {
      c.queue.push({ seq, cmd: sanitizeCmd(cmds[i]) });
      lastSeq = seq;
    }
  }
  while (c.queue.length > MAX_QUEUE) {
    const old = c.queue.shift();
    c.ack = old.seq;
    if (c.queue.length) mergePresses(old.cmd, c.queue[0].cmd);
  }
  // Each cmd carries its own view time (used when it's run); the batch's is a fallback.
  if (Number.isFinite(msg.vt) && !cmds.some((x) => Number.isFinite(x?.vt))) c.viewTime = msg.vt;
}

// Keep one-shot presses (and the fire cmd's viewTime) from a trimmed cmd so a
// click or key tap isn't lost.
export function mergePresses(from, into) {
  if (from.fire && !into.fire) {
    into.fire = true;
    if (from.vt !== null) into.vt = from.vt;
  }
  into.alt ||= from.alt;
  into.jump ||= from.jump;
  into.reload ||= from.reload;
  into.lastWeapon ||= from.lastWeapon;
  into.use ||= from.use;
  into.slot ??= from.slot;
  if (from.actions) into.actions = [...from.actions, ...(into.actions ?? [])];
}

// Safe idle cmd used only after a stall exceeds MAX_CATCHUP_TICKS: stops moving
// and never invents shots or one-shot actions, while preserving look & crouch.
function idleCmd(last) {
  return { ...emptyCmd(), yaw: last.yaw, pitch: last.pitch, duck: last.duck };
}

// Decide what Game.tick() should run for client `c` on the upcoming server tick
// whose game.time will be `nextGameTime`.
// Returns:
// - a single cmd (normal steady-state tick at nextGameTime)
// - null (briefly starved within catch-up window: don't invent movement/fire)
// - an array of { cmd, time, before } catch-up steps (each time <= nextGameTime)
export function nextStepsForClient(c, nextGameTime) {
  const p = c.player;
  if (!p) return null;

  if (c.cmdTime === null || p.life !== c.lastLife) {
    c.lastLife = p.life;
    c.cmdTime = nextGameTime - TICK_DT;
  }

  // Dead players don't accumulate catch-up debt; drain queued cmds so team
  // switches and bot takeovers stay responsive.
  if (!p.alive) {
    c.cmdTime = nextGameTime;
    c.excessTicks = 0;
    const steps = [];
    while (c.queue.length > QUEUE_PRIME && steps.length < MAX_STEPS_PER_TICK - 1) {
      const next = c.queue.shift();
      c.ack = next.seq;
      c.last = next.cmd;
      steps.push({ cmd: next.cmd, time: nextGameTime });
    }
    const next = c.queue.shift();
    if (next) {
      c.ack = next.seq;
      c.last = next.cmd;
      steps.push({ cmd: next.cmd, time: nextGameTime });
    }
    if (!steps.length) return emptyCmd();
    return steps.length === 1 ? steps[0].cmd : steps;
  }

  // Wait briefly for the initial jitter buffer to fill before draining.
  if (!c.primed) {
    if (c.queue.length >= QUEUE_PRIME) {
      c.primed = true;
    } else if (c.queue.length > 0 && ++c.primeWait >= 8) {
      c.primed = true;
    } else {
      c.cmdTime = nextGameTime;
      return null;
    }
  }

  const debtTicks = Math.max(0, Math.round((nextGameTime - c.cmdTime) / TICK_DT));

  // Queue empty: pause cleanly within the catch-up window instead of repeating
  // stale movement/fire (which causes rubber-banding and phantom shots).
  if (c.queue.length === 0) {
    c.excessTicks = 0;
    if (debtTicks <= MAX_CATCHUP_TICKS) return null;
    // Long outage (> 250 ms): cap banked debt and apply an idle tick.
    c.cmdTime = nextGameTime - MAX_CATCHUP_TICKS * TICK_DT;
    return [{ cmd: idleCmd(c.last), time: c.cmdTime }];
  }

  // Gentle clock-drift trim: only when already caught up (no debt) and the
  // queue stays persistently above QUEUE_SOFT_CAP.
  if (debtTicks <= 1 && c.queue.length > QUEUE_SOFT_CAP) {
    if (++c.excessTicks >= EXCESS_TICKS_TO_TRIM) {
      const old = c.queue.shift();
      c.ack = old.seq;
      if (c.queue.length) mergePresses(old.cmd, c.queue[0].cmd);
      c.excessTicks = 0;
    }
  } else {
    c.excessTicks = 0;
  }

  const allowed = Math.min(debtTicks, MAX_STEPS_PER_TICK, c.queue.length);
  if (allowed <= 0) return null;

  if (allowed === 1 && debtTicks === 1) {
    const next = c.queue.shift();
    c.ack = next.seq;
    c.last = next.cmd;
    c.cmdTime = nextGameTime;
    if (next.cmd.vt !== null) c.viewTime = next.cmd.vt;
    return next.cmd;
  }

  const steps = [];
  for (let i = 0; i < allowed; i++) {
    const next = c.queue.shift();
    c.ack = next.seq;
    c.last = next.cmd;
    c.cmdTime += TICK_DT;
    const stepTime = Math.min(nextGameTime, c.cmdTime);
    const vt = next.cmd.vt;
    steps.push({
      cmd: next.cmd,
      time: stepTime,
      before: vt !== null ? () => { c.viewTime = vt; } : null,
    });
  }
  if (Math.abs(nextGameTime - c.cmdTime) < TICK_DT * 0.25) c.cmdTime = nextGameTime;
  return steps;
}

// ---------- Lag compensation ----------

function lerpAngle(a, b, t) {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

export class LagHistory {
  constructor() {
    this.frames = [];
  }

  clear() {
    this.frames.length = 0;
  }

  record(game) {
    this.frames.push({
      time: game.time,
      players: game.players.map((p) => ({
        p, alive: p.alive, pos: [...p.pos], yaw: p.yaw, ducked: p.ducked, duckAmount: p.duckAmount,
      })),
    });
    if (this.frames.length > HISTORY) this.frames.shift();
  }

  // Move everyone except the shooter back to where the shooter saw them, and
  // return a function that puts them back.
  rewind(shooter, viewTime) {
    const hist = this.frames;
    if (!hist.length || !Number.isFinite(viewTime)) return null;
    const latest = hist[hist.length - 1].time;
    const t = Math.max(latest - MAX_LAG_COMP, Math.min(latest, viewTime));
    // The two recorded ticks either side of t, blended the same way the
    // shooter's browser blends snapshots, so hitboxes match drawn stickmen.
    let i = hist.length - 1;
    while (i > 0 && hist[i - 1].time >= t) i--;
    const b = hist[i], a = hist[Math.max(0, i - 1)];
    const f = b.time > a.time ? Math.max(0, Math.min(1, (t - a.time) / (b.time - a.time))) : 1;
    const before = new Map(a.players.map((s) => [s.p, s]));
    const saved = [];
    for (const sb of b.players) {
      const p = sb.p;
      if (p === shooter || !p.alive || !sb.alive) continue;
      let sa = before.get(p) ?? sb;
      // A respawn between the two ticks: don't blend across the map.
      if (!sa.alive || Math.hypot(sa.pos[0] - sb.pos[0], sa.pos[2] - sb.pos[2]) > 1) sa = sb;
      saved.push({ p, pos: p.pos, yaw: p.yaw, ducked: p.ducked, duckAmount: p.duckAmount });
      p.pos = [
        sa.pos[0] + (sb.pos[0] - sa.pos[0]) * f,
        sa.pos[1] + (sb.pos[1] - sa.pos[1]) * f,
        sa.pos[2] + (sb.pos[2] - sa.pos[2]) * f,
      ];
      p.yaw = lerpAngle(sa.yaw, sb.yaw, f);
      p.ducked = f < 0.5 ? sa.ducked : sb.ducked;
      p.duckAmount = sa.duckAmount + (sb.duckAmount - sa.duckAmount) * f;
    }
    return () => {
      for (const s of saved) {
        s.p.pos = s.pos; s.p.yaw = s.yaw; s.p.ducked = s.ducked; s.p.duckAmount = s.duckAmount;
      }
    };
  }
}
