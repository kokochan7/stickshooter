// Objective rounds: bomb defusal and hostage rescue. Active when the game is
// in Teams mode on a map whose type is 'bomb' or 'hostage'.
//
// Red attacks: it gets the bomb and plants it at site A or B, or keeps Blue
// from leading the hostages out. Blue defends the sites and defuses, or
// rescues the hostages. A round ends when a side is wiped out, the bomb goes
// off or is defused, every hostage is rescued, or time runs out (Blue wins a
// bomb round on time, Red wins a hostage round on time).
//
// Like everything in src/sim this has no DOM, so the server runs it too.
import {
  U, ROUND_WIN_LIMIT, ROUND_FREEZE, ROUND_END_TIME, ROUND_TIME, LATE_JOIN, NEVER,
  BOMB_TIMER, PLANT_TIME, DEFUSE_TIME, DEFUSE_KIT_TIME, DEFUSE_RANGE, BOMB_RADIUS, BOMB_DAMAGE,
  BOMB_PLANT_REWARD, HOSTAGE_HEALTH, HOSTAGE_KILL_PENALTY, HOSTAGE_USE_RANGE, HOSTAGE_FOLLOW_DIST, HOSTAGE_SPEED, HOSTAGE_RESCUE_REWARD,
  MAX_MONEY, ROUND_WIN_REWARD, LOSS_BASE, LOSS_STEP, LOSS_MAX, LOSS_MAX_AFTER_STREAK,
} from './constants.js';
import { movePlayer, forwardVec } from './movement.js';
import { computeDamage } from './combat.js';

export const OBJECTIVES = ['bomb', 'hostage'];

export function objectiveFor(mode, map) {
  return mode === 'teams' && OBJECTIVES.includes(map.type) ? map.type : null;
}

// Seconds until the planted bomb beeps again, given seconds left on its timer.
// One beep at a time, like CS 1.6: about every 1.4 s right after the plant,
// then faster and faster, down to rapid-fire beeping in the last second or so.
export function bombBeepInterval(left) {
  const f = Math.max(0, Math.min(1, left / BOMB_TIMER));
  return 0.07 + 1.33 * f ** 0.9;
}

function inRect(r, x, z, pad = 0) {
  return x >= r.min[0] - pad && x <= r.max[0] + pad && z >= r.min[1] - pad && z <= r.max[1] + pad;
}

// Which bomb site (if any) a position is in.
export function siteAt(map, pos) {
  for (const [name, r] of Object.entries(map.sites ?? {})) if (inRect(r, pos[0], pos[2])) return name;
  return null;
}

export function inRescueZone(map, pos) {
  return (map.rescue ?? []).some((r) => inRect(r, pos[0], pos[2]));
}

export function emptyRound() {
  return { n: 0, state: 'none', freezeEnd: 0, endsAt: 0, nextAt: 0, winner: null, reason: null, planted: false };
}

export function emptyEcon() {
  return {
    red: { losses: 0, wins: 0, lossCap: LOSS_MAX },
    blue: { losses: 0, wins: 0, lossCap: LOSS_MAX },
  };
}

export function emptyBomb() {
  return { state: 'none', carrier: null, pos: null, site: null, explodeAt: 0, defuser: null, defuseEnd: 0 };
}

// ---------- Rounds ----------

export function startRound(g) {
  const r = g.round;
  r.n++;
  r.state = 'freeze';
  r.freezeEnd = g.time + ROUND_FREEZE;
  r.endsAt = r.freezeEnd + ROUND_TIME[g.objective];
  r.nextAt = 0;
  r.winner = null;
  r.reason = null;
  r.planted = false;
  g.drops = [];
  g.nades = [];
  // Taken-over bots get their bodies back (gear and all) before the round.
  for (const p of g.players) if (p.controlling) g.releaseBot(p, true);
  for (const p of g.players) {
    g.spawn(p);
    p.frozenUntil = r.freezeEnd;
    p.hostageKills = 0; // the hostage fine starts over at $1000 each round
  }
  g.bomb = emptyBomb();
  g.hostages = [];
  // Last round's carrier doesn't keep the C4.
  for (const p of g.players) takeC4(g, p);
  if (g.objective === 'bomb') {
    // Red's plan for the round, which its bots follow.
    g.plan = g.rand() < 0.5 ? 'A' : 'B';
    giveBomb(g);
  } else {
    g.hostages = (g.map.hostages ?? []).map((pos, i) => newHostage(i + 1, pos));
  }
  g.emit({ type: 'roundStart', n: r.n });
}

// The bomb goes to a random Red player, humans first in line like CS.
function giveBomb(g) {
  const reds = g.players.filter((p) => p.alive && p.team === 'red');
  if (!reds.length) return;
  const humans = reds.filter((p) => !p.isBot);
  const pool = humans.length ? humans : reds;
  const p = pool[Math.floor(g.rand() * pool.length)];
  g.bomb.state = 'carried';
  g.bomb.carrier = p.id;
  g.bomb.pos = [...p.pos];
  giveC4(p);
}

// The carrier has the C4 in its own weapon slot (key 5).
function giveC4(p) {
  p.weapons.c4 = { id: 'c4', clip: 0, reserve: 0 };
}

// Take the C4 away (planted, dropped, new round). If it was in hand, switch
// back to the last weapon, or the best one left.
function takeC4(g, p) {
  if (!p.weapons.c4) return;
  p.weapons.c4 = null;
  if (p.active !== 'c4') return;
  const back = p.lastActive !== 'c4' && p.weapons[p.lastActive] ? p.lastActive
    : ['primary', 'secondary', 'melee'].find((s) => p.weapons[s]) ?? 'melee';
  if (p.alive && p.weapons[back]) g.switchTo(p, back, true);
  else p.active = back;
}

// Holding the C4 (and done taking it out), so a press of use or fire plants.
export function holdingBomb(g, p) {
  return p.active === 'c4' && !!p.weapons.c4 && g.time >= p.deployEnd;
}

export function endRound(g, winner, reason) {
  const r = g.round;
  if (r.state === 'end') return;
  r.state = 'end';
  r.winner = winner;
  r.reason = reason;
  r.nextAt = g.time + ROUND_END_TIME;
  g.rounds[winner]++;
  for (const p of g.players) p.task = null;
  g.bomb.defuser = null;
  const rewards = awardRoundMoney(g, winner, reason);
  g.emit({ type: 'roundEnd', winner, reason, n: r.n, rewards });
  if (g.rounds[winner] >= ROUND_WIN_LIMIT && g.match.state === 'live') {
    r.nextAt = NEVER;
    g.endMatch(null, winner);
  }
}

// CS 1.6 round-end economy:
// - Winners receive $2,500–$3,600 depending on mode and end reason; a single
//   win resets their loss streak, and 2+ consecutive wins cap their next loss
//   streak at $3,000 instead of $3,400.
// - Losers receive $1,400 on a first loss, +$500 per consecutive loss up to
//   their cap ($3,400, or $3,000 after a 2+ win streak).
// - Red gets +$800 per player on a bomb-mode loss if they planted the bomb.
// - Blue gets +$850 per player for every rescued hostage (win or loss).
// - Living Red players/bots receive $0 on a bomb-mode timeout without a plant.
function awardRoundMoney(g, winner, reason) {
  const loser = winner === 'red' ? 'blue' : 'red';
  const wEcon = g.econ[winner];
  const lEcon = g.econ[loser];
  wEcon.wins++;
  wEcon.losses = 0;
  wEcon.lossCap = wEcon.wins >= 2 ? LOSS_MAX_AFTER_STREAK : LOSS_MAX;
  lEcon.wins = 0;
  lEcon.losses++;

  const winPay = ROUND_WIN_REWARD[g.objective]?.[reason] ?? 3250;
  const lossPay = Math.min(lEcon.lossCap, LOSS_BASE + LOSS_STEP * (lEcon.losses - 1));

  const bombPlanted = g.round.planted || g.bomb.state === 'planted' || g.bomb.state === 'defused' || g.bomb.state === 'exploded';
  const redPlantBonus = g.objective === 'bomb' && winner === 'blue' && bombPlanted ? BOMB_PLANT_REWARD : 0;
  const rescued = g.objective === 'hostage' ? g.hostages.filter((h) => h.state === 'rescued').length : 0;
  const blueHostageBonus = rescued * HOSTAGE_RESCUE_REWARD;
  const redTimeoutPenalty = g.objective === 'bomb' && winner === 'blue' && reason === 'time' && !bombPlanted;

  const teamPay = {
    [winner]: winPay,
    [loser]: lossPay,
  };
  teamPay.red += redPlantBonus;
  teamPay.blue += blueHostageBonus;

  const rewards = {};
  for (const p of g.players) {
    if (!(p.team in teamPay)) continue;
    // A bot currently controlled by a human receives its money via the
    // controller's active balance (copied back in releaseBot).
    if (p.controlledBy) continue;
    const base = teamPay[p.team];
    const pay = redTimeoutPenalty && p.team === 'red' && p.alive ? 0 : base;
    p.money = Math.min(MAX_MONEY, p.money + pay);
    rewards[p.id] = pay;
    // A human controlling a bot died earlier in the round, so their own
    // balance always gets the team payout (not the living timeout $0).
    if (p.controlling) {
      p.ownMoney = Math.min(MAX_MONEY, p.ownMoney + base);
    }
  }
  return rewards;
}

// May this dead player spawn right now? Only before a round goes live (or
// just after: joining LATE_JOIN seconds into a round still gets you in).
export function canSpawnNow(g) {
  const r = g.round;
  return r.state === 'freeze' || (r.state === 'live' && g.time - r.freezeEnd < LATE_JOIN);
}

// Round clock, run before the players move.
export function preTick(g) {
  const r = g.round;
  if (r.state === 'freeze' && g.time >= r.freezeEnd) {
    r.state = 'live';
    g.emit({ type: 'roundLive', n: r.n });
  } else if (r.state === 'end' && g.time >= r.nextAt && g.match.state === 'live') {
    startRound(g);
  }
}

// ---------- Per player ----------

// The use key (E): hold to plant or defuse, press to lead a hostage. The
// bomb has to be in your hands to plant (key 5); then fire plants too, like
// CS 1.6.
export function playerUse(g, p, cmd) {
  const pressed = cmd.use && !p.useHeld;
  p.useHeld = !!cmd.use;
  const arming = (cmd.use || cmd.fire) && holdingBomb(g, p);
  const live = g.round.state === 'live' && g.match.state === 'live';
  const b = g.bomb;
  if (g.objective === 'bomb') {
    if (p.task) {
      const ok = live && (p.task.kind === 'plant' ? arming && canPlant(g, p) : cmd.use && b.state === 'planted' && b.defuser === p.id && nearBomb(p, b));
      if (!ok) {
        if (p.task.kind === 'defuse' && b.defuser === p.id) b.defuser = null;
        p.task = null;
        g.emit({ type: 'taskCancel', pid: p.id });
      } else if (g.time >= p.task.end) {
        p.task.kind === 'plant' ? plant(g, p) : defuse(g, p);
      }
    } else if ((cmd.use || arming) && live) {
      if (arming && canPlant(g, p)) {
        p.task = { kind: 'plant', start: g.time, end: g.time + PLANT_TIME };
        g.emit({ type: 'plantStart', pid: p.id });
      } else if (p.team === 'blue' && b.state === 'planted' && !b.defuser && nearBomb(p, b)) {
        const t = p.defuser ? DEFUSE_KIT_TIME : DEFUSE_TIME;
        p.task = { kind: 'defuse', start: g.time, end: g.time + t };
        b.defuser = p.id;
        b.defuseEnd = p.task.end;
        g.emit({ type: 'defuseStart', pid: p.id, kit: !!p.defuser });
      }
    }
  } else if (g.objective === 'hostage' && pressed && g.round.state !== 'end') {
    const h = hostageInReach(g, p);
    if (!h) return;
    if (h.state === 'follow' && h.leader === p.id) {
      h.state = 'idle'; h.leader = null;
      g.emit({ type: 'hostageStop', pid: p.id, id: h.id });
    } else if (p.team === 'blue') {
      h.state = 'follow'; h.leader = p.id; h.path = null; h.repathAt = 0;
      g.emit({ type: 'hostageFollow', pid: p.id, id: h.id });
    }
  }
}

export function canPlant(g, p) {
  return g.bomb.state === 'carried' && g.bomb.carrier === p.id && p.onGround && !!siteAt(g.map, p.pos);
}

function nearBomb(p, b) {
  return b.pos && Math.hypot(p.pos[0] - b.pos[0], p.pos[2] - b.pos[2]) < DEFUSE_RANGE && Math.abs(p.pos[1] - b.pos[1]) < 1.6;
}

export function canDefuse(g, p) {
  const b = g.bomb;
  return p.alive && p.team === 'blue' && b.state === 'planted' && (!b.defuser || b.defuser === p.id) && nearBomb(p, b);
}

// The hostage you're looking at and close enough to lead (or let go).
export function hostageInReach(g, p) {
  const f = forwardVec(p.yaw);
  let best = null, bestScore = Infinity;
  for (const h of g.hostages) {
    if (h.state === 'rescued' || h.state === 'dead') continue;
    const dx = h.pos[0] - p.pos[0], dz = h.pos[2] - p.pos[2];
    const d = Math.hypot(dx, dz);
    if (d > HOSTAGE_USE_RANGE || Math.abs(h.pos[1] - p.pos[1]) > 1.5) continue;
    const score = d - (d > 0.01 ? (dx * f[0] + dz * f[2]) / d : 1) * 0.8;
    if (score < bestScore) { bestScore = score; best = h; }
  }
  return best;
}

function plant(g, p) {
  const b = g.bomb;
  b.state = 'planted';
  b.carrier = null;
  b.pos = [p.pos[0], p.pos[1], p.pos[2]];
  b.site = siteAt(g.map, p.pos);
  b.explodeAt = g.time + BOMB_TIMER;
  b.defuser = null;
  p.task = null;
  g.round.planted = true;
  takeC4(g, p);
  g.emit({ type: 'planted', pid: p.id, site: b.site, pos: b.pos });
}

function defuse(g, p) {
  const b = g.bomb;
  b.state = 'defused';
  b.defuser = null;
  p.task = null;
  g.emit({ type: 'defused', pid: p.id, pos: b.pos });
  endRound(g, 'blue', 'defused');
}

// The carrier walking over a dropped bomb, or any Red player.
export function touchBomb(g, p) {
  const b = g.bomb;
  if (b.state !== 'dropped' || p.team !== 'red') return;
  if (b.noPickup && b.noPickup.pid === p.id && g.time < b.noPickup.until) return;
  if (Math.hypot(p.pos[0] - b.pos[0], p.pos[2] - b.pos[2]) < 0.9 && Math.abs(p.pos[1] - b.pos[1]) < 1.6) {
    b.state = 'carried';
    b.carrier = p.id;
    giveC4(p);
    g.emit({ type: 'bombPickup', pid: p.id });
  }
}

// Called when the carrier dies, leaves or changes team, or drops it on
// purpose (G with the bomb in hand: it lands a step ahead, and the one who
// dropped it can't pick it straight back up).
export function dropBomb(g, p, thrown = false) {
  const b = g.bomb;
  if (b.state !== 'carried' || b.carrier !== p.id) return;
  b.state = 'dropped';
  b.carrier = null;
  takeC4(g, p);
  let x = p.pos[0], z = p.pos[2];
  if (thrown) {
    const f = forwardVec(p.yaw);
    const wall = g.world.raycast(x, p.pos[1] + 0.5, z, f[0], 0, f[2], 1.5);
    const d = wall ? Math.max(0, wall.t - 0.3) : 1.2;
    x += f[0] * d; z += f[2] * d;
    b.noPickup = { pid: p.id, until: g.time + 1.5 };
  } else {
    b.noPickup = null;
  }
  // Rest it on whatever is under it.
  const h = g.world.raycast(x, p.pos[1] + 0.5, z, 0, -1, 0, 40);
  b.pos = [x, h ? p.pos[1] + 0.5 - h.t : p.pos[1], z];
  g.emit({ type: 'bombDrop', pid: p.id, pos: b.pos });
}

// A player who leaves or dies lets go of the hostages following them.
export function releaseHostages(g, p) {
  for (const h of g.hostages) if (h.leader === p.id && h.state === 'follow') { h.state = 'idle'; h.leader = null; }
}

// ---------- After everyone moved ----------

export function update(g, dt) {
  const b = g.bomb;
  if (b.state === 'carried') {
    const c = g.getPlayer(b.carrier);
    if (c) {
      b.pos = [c.pos[0], c.pos[1], c.pos[2]];
      if (!c.weapons.c4) giveC4(c);
    }
  }
  if (b.state === 'planted' && g.time >= b.explodeAt) explode(g);
  for (const h of g.hostages) updateHostage(g, h, dt);
  if (g.round.state === 'live') checkWin(g);
}

function explode(g) {
  const b = g.bomb;
  b.state = 'exploded';
  b.defuser = null;
  g.emit({ type: 'explode', pos: b.pos });
  for (const p of g.players) {
    if (!p.alive) continue;
    const d = Math.hypot(p.pos[0] - b.pos[0], p.pos[1] + 1 - b.pos[1], p.pos[2] - b.pos[2]);
    if (d >= BOMB_RADIUS) continue;
    const dmg = BOMB_DAMAGE * (1 - d / BOMB_RADIUS) ** 2;
    // Armor takes the edge off like a body shot would.
    const absorbed = p.armor > 0 ? Math.min(p.armor * 2, dmg * 0.5) : 0;
    p.armor = Math.max(0, p.armor - absorbed / 2);
    const taken = Math.floor(dmg - absorbed);
    if (taken < 1) continue;
    p.health -= taken;
    p.lastHurtTime = g.time;
    p.lastHitDir = null;
    g.emit({ type: 'hit', attacker: null, victim: p.id, damage: taken, group: 'chest', pos: [p.pos[0], p.pos[1] + 1.2, p.pos[2]], armorHit: absorbed > 0, wallbang: false, weapon: null, from: b.pos });
    if (p.health <= 0) { p.health = 0; g.kill(p, null, null, false, false, 'bomb'); }
  }
  if (g.round.state === 'live') endRound(g, 'red', 'bomb');
}

function checkWin(g) {
  const count = { red: 0, blue: 0 }, alive = { red: 0, blue: 0 };
  for (const p of g.players) {
    if (!(p.team in count)) continue;
    count[p.team]++;
    if (p.alive) alive[p.team]++;
  }
  const both = count.red > 0 && count.blue > 0;
  if (g.objective === 'bomb') {
    const planted = g.bomb.state === 'planted';
    if (!planted && g.time >= g.round.endsAt) return endRound(g, 'blue', 'time');
    if (both && alive.blue === 0) return endRound(g, 'red', 'eliminated');
    if (both && alive.red === 0 && !planted) return endRound(g, 'blue', 'eliminated');
  } else {
    // Every hostage still alive is out: Blue wins (if they saved any; with
    // all of them dead there's nothing left to rescue and the round plays on).
    const left = g.hostages.filter((h) => h.state !== 'rescued' && h.state !== 'dead');
    if (!left.length && g.hostages.some((h) => h.state === 'rescued')) return endRound(g, 'blue', 'rescued');
    if (g.time >= g.round.endsAt) return endRound(g, 'red', 'time');
    if (both && alive.blue === 0) return endRound(g, 'red', 'eliminated');
    if (both && alive.red === 0) return endRound(g, 'blue', 'eliminated');
  }
}

// ---------- Hostages ----------

function newHostage(id, pos) {
  return {
    id, pos: [...pos], prevPos: [...pos], vel: [0, 0, 0], yaw: Math.PI * 2 * ((id * 0.37) % 1),
    state: 'idle', leader: null, onGround: true, ducked: false, duckAmount: 0, stamina: 0,
    path: null, pathIdx: 0, repathAt: 0, stuck: 0,
    // Shootable like a player (combat.js traces anything with these).
    isHostage: true, team: 'hostage', alive: true, health: HOSTAGE_HEALTH, armor: 0, helmet: false,
  };
}

// Escalating fine for killing hostages: the nth one a player kills in a
// round costs n x HOSTAGE_KILL_PENALTY ($1000, then $2000, $3000...).
export function hostageFine(n) {
  return HOSTAGE_KILL_PENALTY * n;
}

// A bullet, knife or grenade hurting a hostage. Anyone can do it, either team.
export function hurtHostage(g, h, attacker, raw, group, point, def, from = null) {
  if (!h.alive || h.state === 'dead' || h.state === 'rescued') return;
  const { damage } = computeDamage(h, raw, group, def);
  h.health -= damage;
  g.emit({ type: 'hostageHit', attacker: attacker?.id ?? null, id: h.id, damage, group, weapon: def?.id ?? null, pos: point, from: from ? [...from] : attacker ? [...attacker.pos] : null });
  if (h.health > 0) return;
  h.health = 0;
  h.alive = false;
  h.state = 'dead';
  h.leader = null;
  h.path = null;
  let fine = 0;
  if (attacker) {
    const n = attacker.hostageKills = (attacker.hostageKills ?? 0) + 1;
    fine = hostageFine(n);
    attacker.money = Math.max(0, attacker.money - fine);
  }
  g.emit({ type: 'hostageKilled', pid: attacker?.id ?? null, id: h.id, fine, pos: [...h.pos] });
}

const STOP = { fwd: 0, side: 0, jump: false, duck: false, walk: false, yaw: 0 };

function updateHostage(g, h, dt) {
  h.prevPos[0] = h.pos[0]; h.prevPos[1] = h.pos[1]; h.prevPos[2] = h.pos[2];
  if (h.state === 'rescued' || h.state === 'dead') return;
  const leader = h.state === 'follow' ? g.getPlayer(h.leader) : null;
  if (h.state === 'follow' && (!leader || !leader.alive)) { h.state = 'idle'; h.leader = null; }
  let cmd = { ...STOP, yaw: h.yaw };
  if (leader && leader.alive) {
    const dx = leader.pos[0] - h.pos[0], dz = leader.pos[2] - h.pos[2];
    const dist = Math.hypot(dx, dz);
    if (dist > HOSTAGE_FOLLOW_DIST) {
      let tx = leader.pos[0], tz = leader.pos[2];
      const nav = g.nav;
      // Straight at the leader only if the whole body fits along the line,
      // not just its middle (or a hostage snags on a door's edge).
      const ox = (-dz / dist) * 0.35, oz = (dx / dist) * 0.35;
      const hy = h.pos[1];
      const clear = Math.abs(leader.pos[1] - hy) < 0.6
        && nav.walkable(h.pos[0], h.pos[2], tx, tz, hy)
        && nav.walkable(h.pos[0] + ox, h.pos[2] + oz, tx + ox, tz + oz, hy)
        && nav.walkable(h.pos[0] - ox, h.pos[2] - oz, tx - ox, tz - oz, hy);
      if (!clear) {
        if (!h.path || g.time >= h.repathAt || h.pathIdx >= h.path.length) {
          h.path = nav.findPath(h.pos[0], h.pos[2], tx, tz, null, { ay: h.pos[1], by: leader.pos[1], walkOnly: true });
          h.pathIdx = 0;
          h.repathAt = g.time + 0.5;
        }
        while (h.path && h.pathIdx < h.path.length && Math.hypot(h.path[h.pathIdx][0] - h.pos[0], h.path[h.pathIdx][1] - h.pos[2]) < 0.5) h.pathIdx++;
        if (h.path && h.pathIdx < h.path.length) [tx, tz] = h.path[h.pathIdx];
      } else {
        h.path = null;
      }
      h.yaw = Math.atan2(-(tx - h.pos[0]), -(tz - h.pos[2]));
      cmd = { ...STOP, fwd: 1, yaw: h.yaw, walk: dist < HOSTAGE_FOLLOW_DIST + 1 };
      // Hop over whatever we're stuck on.
      if (Math.hypot(h.vel[0], h.vel[2]) < 0.5) h.stuck += dt; else h.stuck = 0;
      if (h.stuck > 0.8 && h.onGround) { cmd.jump = true; h.stuck = 0; h.repathAt = 0; }
    } else {
      h.yaw = Math.atan2(-dx, -dz);
      cmd.yaw = h.yaw;
    }
  }
  if (h.state === 'follow' || !h.onGround || Math.hypot(h.vel[0], h.vel[2]) > 0.01) {
    movePlayer(g.world, h, cmd, dt, HOSTAGE_SPEED * U, g.waterSurface(h.pos[0], h.pos[2]));
  }
  if (h.state === 'follow' && inRescueZone(g.map, h.pos)) {
    h.state = 'rescued';
    h.alive = false;
    g.emit({ type: 'rescued', pid: h.leader, id: h.id });
    h.leader = null;
  }
}

// ---------- Network ----------

// What clients need to draw the objective (sent with every snapshot).
export function objectiveInfo(g) {
  if (!g.objective) return null;
  const b = g.bomb;
  return {
    kind: g.objective,
    round: g.round,
    rounds: g.rounds,
    bomb: { state: b.state, carrier: b.carrier, pos: b.pos, site: b.site, explodeAt: b.explodeAt, defuser: b.defuser, defuseEnd: b.defuseEnd },
    hostages: g.hostages.map((h) => ({ id: h.id, pos: h.pos, yaw: h.yaw, state: h.state, leader: h.leader, vel: h.vel })),
  };
}

// The client side of objectiveInfo.
export function applyObjectiveInfo(g, o) {
  if (!o) return;
  g.round = o.round;
  g.rounds = o.rounds;
  g.bomb = o.bomb;
  const old = new Map(g.hostages.map((h) => [h.id, h]));
  g.hostages = o.hostages.map((s) => {
    const h = old.get(s.id) ?? newHostage(s.id, s.pos);
    h.prevPos = h.pos;
    h.pos = s.pos; h.yaw = s.yaw; h.state = s.state; h.leader = s.leader; h.vel = s.vel;
    h.alive = s.state !== 'rescued' && s.state !== 'dead';
    return h;
  });
}
