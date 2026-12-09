// Bot brain: looks at the game state and produces the same cmd a human client
// would send. Bots never touch game state directly except to buy on spawn.
import { emptyCmd } from './game.js';
import { WEAPONS, GEAR, WEAPON_FILTERS, weaponValue, teamCanBuy } from './weapons.js';
import { STAND_EYE, DUCK_EYE, U, GRAVITY, NADE_GRAVITY, NADE_PIN_TIME } from './constants.js';
import { forwardVec, rightVec, aimDir } from './movement.js';
import { isEnemy } from './combat.js';
import { siteAt, canPlant, canDefuse, hostageInReach } from './objective.js';
import { teamPlan, mapMiddle } from './botplan.js';
import { WP_JUMP, WP_CROUCH } from './nav.js';

const DEG = Math.PI / 180;
const COS_FOV = Math.cos(75 * DEG);
const EMPTY_TEAM = Object.freeze([]);

// reaction: seconds before the first shot at a new target. aimError: initial
// miss in degrees, shrinking at errorDecay per second. wobble: an aim drift in
// degrees that never settles, so bots miss at range even when tracking.
// hurtFlinch: degrees of aim knocked off when the bot is hit. lead: how much
// of the target's movement the bot predicts.
// armor: chance a bot buys Kevlar + helmet when it can afford them (Kenny's
// numbers: easy 30%, medium 50%, hard always). escape: chance a bot breaks
// off to cover when it's hurt badly or outnumbered.
export const DIFFICULTY = {
  easy: { reaction: 0.8, aimError: 16, errorDecay: 0.9, wobble: 3.2, hurtFlinch: 8, lead: 0, head: 0.04, turn: 200, spray: 0.1, burst: 0.6, armor: 0.3, escape: 0.2 },
  normal: { reaction: 0.55, aimError: 12, errorDecay: 1.5, wobble: 2.0, hurtFlinch: 6, lead: 0.3, head: 0.1, turn: 300, spray: 0.3, burst: 0.8, armor: 0.5, escape: 0.5 },
  hard: { reaction: 0.35, aimError: 8, errorDecay: 2.4, wobble: 1.1, hurtFlinch: 4, lead: 0.6, head: 0.22, turn: 460, spray: 0.55, burst: 1.1, armor: 1, escape: 0.85 },
};

// Bots in the same game know about each other (as a team would on comms), so
// they can spread out: different roles, routes, targets and spots. Keyed by
// game so the client and the server room never share one.
const registry = new WeakMap();
function brainsOf(game) {
  let m = registry.get(game);
  if (!m) registry.set(game, (m = new Map()));
  return m;
}

// Each bot plays a role, dealt out so a team gets a mix:
//   rush    - takes the short way, chases noise, roams far
//   support - plays near the middle of the pack, trades kills
//   flank   - takes long detours to hit enemies from the side
//   anchor  - holds an angle for a while, rarely chases sounds
//   lurk    - goes where its team isn't, takes side routes
export const ROLES = ['rush', 'flank', 'anchor', 'support', 'lurk'];
const ROLE = {
  rush: { curiosity: 0.9, detour: 0, hold: [0, 1], crouch: 0.15, chase: 7 },
  flank: { curiosity: 0.6, detour: 0.85, hold: [0.5, 2], crouch: 0.3, chase: 6 },
  anchor: { curiosity: 0.25, detour: 0.2, hold: [4, 9], crouch: 0.55, chase: 3 },
  support: { curiosity: 0.55, detour: 0.3, hold: [1, 3], crouch: 0.3, chase: 5 },
  lurk: { curiosity: 0.35, detour: 0.7, hold: [2, 5], crouch: 0.4, chase: 4 },
};

// What bots buy, weighted like a CS lobby: lots of AKs and M4s, the odd
// sniper or machine gun. In team modes each bot skips the other side's guns.
// The weight is then tilted by money (see pickPrimary): a poor bot leans to
// cheap SMGs and shotguns, a rich one to rifles and up.
export const PRIMARY_WEIGHTS = {
  ak47: 10, m4a1: 10, galil: 3, famas: 3, sg552: 3, aug: 3,
  mp5: 3, p90: 2, ump45: 2, uzi: 1, mac10: 2, tmp: 2,
  shotgun: 1, autoshotgun: 1, awp: 2, scout: 1, g3sg1: 1, sg550: 1, m249: 1, minigun: 1,
};
// Pistol upgrades a bot with money to spare (or saving on an eco) buys.
const PISTOL_POOL = ['deagle', 'deagle', 'p228', 'fiveseven', 'elites'];

// Beyond this many metres a bot plays a long-range fight: stops before it
// shoots, taps short bursts and lines the shot up more carefully.
const LONG_RANGE = 18;
// How much of the bot's angular aim error is left at dist metres: all of it
// up close, falling to 45% by about 40 m.
export function rangeAim(dist) {
  return Math.max(0.45, Math.min(1, LONG_RANGE / Math.max(1, dist)));
}

// Speed (CS units/s) a bot slows to before a long shot: snipers need to be
// all but still, other guns just below their run spread.
function stillSpeed(def) {
  const type = def?.accuracy?.type;
  if (type === 'sniper' || type === 'autosniper') return 12;
  return Math.max(12, (def?.runThreshold ?? 140) * 0.6);
}

function wrapAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export class BotBrain {
  // nav is optional: bots use the game's (it changes with the map).
  constructor(game, player, nav = null, difficulty = 'normal') {
    this.game = game;
    this.p = player;
    this.skill = DIFFICULTY[difficulty] ?? DIFFICULTY.normal;
    this.role = null;
    this.roleTeam = null;
    this.style = ROLE.support;
    // Personal quirks that last for the whole game: how quickly this bot
    // looks around, and a bias per enemy so two bots that see the same pair
    // of enemies don't always pick the same one.
    this.scanEvery = 0.085 + Math.random() * 0.05;
    this.bias = Math.random() * 1000;
    this.mood = 0;
    // How this bot moves: how sharply it turns while running (rad/s), and
    // how often it looks off to the side.
    this.turnRate = 5 + Math.random() * 4;
    this.glanceEvery = 1.2 + Math.random() * 2.5;
    brainsOf(game).set(player.id, this);
    this.reset();
  }

  // Unregister this brain when the bot is removed from the game so stale
  // brains don't accumulate in the game's registry.
  dispose() {
    const m = registry.get(this.game);
    if (!m) return;
    if (m.get(this.p.id) === this) m.delete(this.p.id);
    m.teamCache = null;
  }

  // Other bots on our side that are alive (in FFA: every other bot, used only
  // for spreading out, never for holding fire).
  allies() {
    return this.team().filter((b) => b !== this);
  }

  // Our side's living bots, self included, sorted by id. Worked out once per
  // tick for everyone: with 128 bots, rebuilding it in every call was the
  // bulk of a tick.
  team() {
    const g = this.game, m = brainsOf(g);
    let c = m.teamCache;
    const rev = g._rosterRev ?? -1;
    if (c && c.tick === g.tickCount && c.rev === rev && c.size === m.size && c.mode === g.mode) {
      return c.lists.get(g.mode !== 'teams' ? 'ffa' : this.p.team) ?? EMPTY_TEAM;
    }
    let alive = 0;
    for (const b of m.values()) if (b.p.alive && b.p.controlledBy == null) alive++;
    if (c && c.rev === rev && c.size === m.size && c.mode === g.mode && c.alive === alive) {
      c.tick = g.tickCount;
      return c.lists.get(g.mode !== 'teams' ? 'ffa' : this.p.team) ?? EMPTY_TEAM;
    }
    const inGame = new Set(g.players);
    c = m.teamCache = { tick: g.tickCount, rev, size: m.size, mode: g.mode, alive, lists: new Map() };
    for (const [id, b] of m) {
      if (!inGame.has(b.p)) { m.delete(id); continue; }
      if (!b.p.alive || b.p.controlledBy != null) continue;
      const key = g.mode !== 'teams' ? 'ffa' : b.p.team;
      let list = c.lists.get(key);
      if (!list) c.lists.set(key, (list = []));
      list.push(b);
    }
    c.size = m.size;
    for (const list of c.lists.values()) list.sort((a, b) => a.p.id - b.p.id);
    return c.lists.get(g.mode !== 'teams' ? 'ffa' : this.p.team) ?? EMPTY_TEAM;
  }

  // Take the role our team has least of (ties broken at random).
  pickRole() {
    const counts = Object.fromEntries(ROLES.map((r) => [r, 0]));
    const g = this.game;
    for (const b of brainsOf(g).values()) {
      if (b === this || g.getPlayer(b.p.id) !== b.p || !b.role) continue;
      if (g.mode !== 'teams' || b.p.team === this.p.team) counts[b.role]++;
    }
    const min = Math.min(...Object.values(counts));
    const opts = ROLES.filter((r) => counts[r] === min);
    this.role = opts[Math.floor(Math.random() * opts.length)];
    this.roleTeam = this.p.team;
    this.style = ROLE[this.role];
  }

  get nav() { return this.game.nav; }

  setDifficulty(d) { this.skill = DIFFICULTY[d] ?? DIFFICULTY.normal; }

  reset() {
    this.yaw = this.p.yaw;
    this.pitch = 0;
    this.path = null;
    this.pathIdx = 0;
    this.pathGoal = null;
    this.pathFailUntil = 0;
    this.repathAt = 0;
    this.repathStaticAt = 0;
    this.target = null;
    this.targetVisible = false;
    this.lastSeenPos = null;
    this.lastSeenTime = -100;
    this.reactionUntil = 0;
    this.aimErr = [0, 0];
    this.nextScan = 0;
    this.burstLeft = 0;
    this.burstPauseUntil = 0;
    this.lastFireSeen = this.p.lastFire;
    this.strafeDir = 1;
    this.strafeChangeAt = 0;
    this.stuckTime = 0;
    this.jumpNext = false;
    this.bought = false;
    this.wasAlive = false;
    this.fireToggle = false;
    this.altToggle = false;
    this.aimHead = false;
    this.crouchFire = false;
    this.wobblePhase = [Math.random() * 10, Math.random() * 10];
    this.lastHurtSeen = this.p.lastHurtTime;
    this.dropGoal = null; // id of a gun on the ground worth more than ours
    this.objSpot = null; // where the objective wants us: [x, z, floor height]
    this.objSpotKey = '';
    this.objSpotUntil = 0;
    this.useToggle = false;
    this.via = null; // detour point on the way to `viaFor`
    this.viaFor = null;
    this.goalKey = null; // the goal the current path leads to
    this.roamGoal = null;
    this.holdUntil = 0; // anchoring at a roam spot until then
    this.holdYaw = 0;
    this.investigating = false;
    this.ignoreNoiseUntil = 0;
    this.hostageGoal = null;
    this.cover = null; // { spot, peek, low, enemy, phase, ... }
    this.coverSearchAt = 0;
    this.decideAt = 0;
    this.engagedWith = null;
    this.engageRoll = 0;
    this.pushing = false;
    this.rotateRoll = Math.random();
    this.travelDir = null; // smoothed running direction
    this.startAt = 0; // don't leave the spawn before this
    this.paceUntil = 0; // next time we decide whether to walk or pause
    this.walking = false;
    this.pauseUntil = 0;
    this.pauseYaw = 0;
    this.glanceNext = 0;
    this.glanceUntil = 0;
    this.glanceOff = 0;
    this.pathSeed = (Math.random() * 1e9) | 0; // this life's own idea of the best routes
    this.escapeUntil = 0;
    this.escapeCheckAt = 0;
    this.enemiesSeen = 0;
    this.guardDuck = false;
    this.nadeThrow = null; // { slot, aim: [x, y, z], phase, until }
    this.nadeNextTry = 0;
    this.smokeTried = 0;
    this._nextClearPath = null;
    this._nextClearIdx = -1;
    this._nextClearAt = -1;
    this._nextClearVal = false;
  }

  // Throw a grenade now and then: an HE at someone at mid
  // range, or at the spot an enemy just ducked out of sight.
  considerNade(tgt, dist, lost) {
    const g = this.game, p = this.p, t = g.time;
    if (t < this.nadeNextTry || p.task || p.reloading || g.frozen(p)) return;
    // The HE is our gun (Gun Game's HE level, or Grenades only free for all),
    // so throw it every chance.
    const heLevel = (g.mode === 'gungame' && !p.weapons.primary && !p.weapons.secondary) || g.weaponRule() === 'grenade';
    this.nadeNextTry = t + (heLevel ? 0.3 : 1.5 + Math.random());
    if (dist < (heLevel ? 4 : 8) || dist > 26) return;
    if (!(p.weapons.grenade?.clip > 0)) return;
    // A lost enemy is the classic grenade; in a straight fight it's rarer.
    if (!heLevel && Math.random() > (lost ? 0.45 : 0.12)) return;
    const pos = lost ? this.lastSeenPos : tgt.pos;
    // Don't land it on teammates.
    if (g.mode === 'teams') {
      for (const b of this.team()) {
        if (b === this) continue;
        const dx = b.p.pos[0] - pos[0], dz = b.p.pos[2] - pos[2];
        if (dx * dx + dz * dz < 36) return;
      }
    }
    // Or on hostages (killing one costs money).
    for (const h of g.hostages) {
      if (!h.alive) continue;
      const dx = h.pos[0] - pos[0], dz = h.pos[2] - pos[2];
      if (dx * dx + dz * dz < 144) return;
    }
    // Don't bounce an HE off a wall or crate right in front of our own face.
    const solve = this.throwAngles(pos);
    let a = -solve.pitch / DEG;
    a = a < 0 ? -10 + a * (80 / 90) : -10 + a * (100 / 90);
    const dir = aimDir(solve.yaw, -a * DEG);
    const eye = g.eyePos(p);
    if (!g.world.visible(eye[0], eye[1], eye[2], eye[0] + dir[0] * 2.2, eye[1] + dir[1] * 2.2, eye[2] + dir[2] * 2.2)) return;
    this.startNade('grenade', [pos[0], pos[1], pos[2]]);
  }

  startNade(slot, aim) {
    this.nadeThrow = { slot, aim, phase: 'draw', until: this.game.time + 2.5 };
    const heWar = this.game.mode === 'gungame' || this.game.weaponRule() === 'grenade';
    this.nadeNextTry = this.game.time + (heWar ? 1 : 6 + Math.random() * 6);
  }

  // Draw the grenade, turn to the throwing angle, pull the pin, let go.
  nadeStep(cmd, dt) {
    const g = this.game, p = this.p, t = g.time;
    const nt = this.nadeThrow;
    if (!nt) return;
    const w = p.weapons[nt.slot];
    if (t > nt.until || ((!w || w.clip <= 0) && nt.phase !== 'thrown')) { this.nadeThrow = null; return; }
    const solve = this.throwAngles(nt.aim);
    this.turnTowards(solve.yaw, solve.pitch, dt, 1.4);
    if (nt.phase === 'draw') {
      if (p.active !== nt.slot) { cmd.slot = nt.slot; return; }
      if (t < p.deployEnd) return;
      nt.phase = 'pin';
    }
    if (nt.phase === 'pin') {
      const err = Math.hypot(wrapAngle(solve.yaw - this.yaw), solve.pitch - this.pitch);
      if (!p.nadePin) { cmd.fire = true; return; }
      if (t < p.nadePin + NADE_PIN_TIME || err > 0.06) { cmd.fire = true; return; }
      // Let go: the throw happens this tick.
      nt.phase = 'thrown';
      this.nadeThrow = null;
    }
  }

  // Yaw and pitch that land a throw near aim (no walls considered): try a
  // spread of pitches with the same throw speed rule as Game.throwGrenade
  // and keep the one that comes down closest.
  throwAngles(aim) {
    const g = this.game, p = this.p;
    const eye = g.eyePos(p);
    const dx = aim[0] - eye[0], dz = aim[2] - eye[2];
    const yaw = Math.atan2(-dx, -dz);
    const want = Math.hypot(dx, dz);
    const key = `${aim[0].toFixed(1)},${aim[2].toFixed(1)},${eye[0].toFixed(1)},${eye[2].toFixed(1)}`;
    if (this._throwKey === key) return { yaw, pitch: this._throwPitch };
    const grav = GRAVITY * NADE_GRAVITY;
    const def = WEAPONS.hegrenade.grenade;
    let best = 0, bestErr = Infinity;
    for (let deg = -20; deg <= 60; deg += 2.5) {
      let a = -deg;
      a = a < 0 ? -10 + a * (80 / 90) : -10 + a * (100 / 90);
      const speed = Math.min(def.maxSpeed, (90 - a) * def.throwMul) * U;
      const d = aimDir(0, -a * DEG);
      const vh = Math.hypot(d[0], d[2]) * speed, vy = d[1] * speed;
      // Height relative to the target when it has flown `want` metres.
      const tt = want / Math.max(0.1, vh);
      const y = eye[1] + vy * tt - 0.5 * grav * tt * tt;
      const err = Math.abs(y - (aim[1] + 0.2)) + (tt > 2.5 ? 5 : 0);
      if (err < bestErr) { bestErr = err; best = deg; }
    }
    this._throwKey = key;
    this._throwPitch = best * DEG;
    return { yaw, pitch: this._throwPitch };
  }

  think(dt) {
    const g = this.game, p = this.p;
    const cmd = emptyCmd();
    if (!p.alive || p.controlledBy != null) {
      if (this.wasAlive) this.reset();
      this.wasAlive = false;
      cmd.yaw = p.yaw; cmd.pitch = p.pitch;
      return cmd;
    }
    // A new life (respawn, or a new match respawning everyone at once).
    if (this.life !== p.life) {
      this.reset();
      this.life = p.life;
      this.wasAlive = true;
      this.yaw = p.yaw; this.pitch = 0;
      if (!this.role || this.roleTeam !== p.team) this.pickRole();
      this.mood = (Math.random() - 0.5) * 0.3;
      // Leave the spawn in our own time, not on the same tick as everyone.
      this.startAt = Math.max(g.time, p.frozenUntil ?? 0) + Math.random() * (this.role === 'rush' ? 0.4 : 1.2);
      this.glanceNext = g.time + Math.random() * this.glanceEvery;
      this.buyLoadout();
    }
    // Frozen (round buy time / match start / match over): cannot move, shoot,
    // or use. Skip AI pathing/raycasts so stuck detection doesn't fire and
    // burn A* paths while standing still.
    if (g.frozen(p)) {
      this.stuckTime = 0;
      this.jumpNext = false;
      if (p.active !== 'primary' && weaponValue(p.weapons.primary) > 0) cmd.slot = 'primary';
      cmd.yaw = this.yaw; cmd.pitch = this.pitch;
      return cmd;
    }
    const t = g.time;
    const eye = g.eyePos(p);
    const def = g.activeDef(p);
    const w = g.activeWeapon(p);

    // --- Perception (10 Hz) ---
    if (t >= this.nextScan) {
      this.nextScan = t + this.scanEvery;
      this.scan(eye);
    }

    let moveDir = null; // world-space [x, z]
    let wantFire = false;
    let fightDist = Infinity;
    let brake = null; // counter-strafe direction, [x, z]
    this.braking = false;

    // Out of ammo: switch to a gun that still has some, or the knife.
    if (w && !def.melee && !def.bomb && w.clip === 0 && w.reserve === 0) {
      cmd.slot = ['primary', 'secondary'].find((s) => s !== p.active && weaponValue(p.weapons[s]) > 0) ?? 'melee';
    }
    // The bomb is only taken out to plant (see objective()); otherwise put
    // a gun back in hand.
    if (w && def.bomb && !p.task && !(this.objSpotKey === 'plant-here' && canPlant(g, p))) {
      cmd.slot = ['primary', 'secondary'].find((s) => weaponValue(p.weapons[s]) > 0) ?? 'melee';
    }
    const tgt = this.target ? g.getPlayer(this.target) : null;
    const inCombat = !!(tgt && tgt.alive && this.targetVisible);
    // Prefer a primary with ammo when out of combat, or when holding knife in
    // combat with a loaded primary.
    if (!cmd.slot && !this.nadeThrow && !p.task && p.active !== 'primary' && !def?.bomb && !def?.grenade) {
      const prim = p.weapons.primary;
      if (weaponValue(prim) > 0 && (!inCombat || (prim.clip > 0 && p.active === 'melee'))) {
        cmd.slot = 'primary';
      }
    }

    if (inCombat) {
      // --- Combat ---
      const aimY = this.aimHead ? (tgt.ducked ? 0.88 : 1.6) : (tgt.ducked ? 0.6 : 1.1);
      // Lead the target a little based on its velocity.
      const lead = 0.05 * this.skill.lead;
      const ax = tgt.pos[0] + tgt.vel[0] * lead, ay = tgt.pos[1] + aimY, az = tgt.pos[2] + tgt.vel[2] * lead;
      const dx = ax - eye[0], dy = ay - eye[1], dz = az - eye[2];
      const dist = Math.hypot(dx, dy, dz);
      fightDist = dist;
      // Mid-fight close-range empty primary: pull a loaded pistol instead of
      // reloading for 3 s in the enemy's face.
      if (!cmd.slot && p.active === 'primary' && w && w.clip === 0 && dist < 12 && p.weapons.secondary?.clip > 0) {
        cmd.slot = 'secondary';
      } else if (!cmd.slot && p.active === 'secondary' && dist >= 12 && p.weapons.primary?.clip > 0) {
        cmd.slot = 'primary';
      }
      let wantYaw = Math.atan2(-dx, -dz);
      let wantPitch = Math.atan2(dy, Math.hypot(dx, dz));
      // Aim error shrinks the longer we track the target.
      const decay = Math.exp(-this.skill.errorDecay * dt);
      this.aimErr[0] *= decay; this.aimErr[1] *= decay;
      // Getting shot throws the aim off again.
      if (p.lastHurtTime > this.lastHurtSeen) {
        this.lastHurtSeen = p.lastHurtTime;
        const f = this.skill.hurtFlinch;
        this.aimErr[0] += (Math.random() * 2 - 1) * f;
        this.aimErr[1] += (Math.random() * 2 - 1) * f * 0.6;
      }
      // A slow drift that never settles, larger while the bot or target moves.
      // Far out, a player slows down and lines the shot up with care, so the
      // drift and the starting miss shrink in angle (not all the way: the
      // miss in metres still grows with range).
      const far = rangeAim(dist);
      const moving = Math.min(1, (Math.hypot(p.vel[0], p.vel[2]) + Math.hypot(tgt.vel[0], tgt.vel[2])) / 4);
      const wob = this.skill.wobble * (0.6 + 0.6 * moving) * far;
      wantYaw += (this.aimErr[0] * far + wob * Math.sin(t * 1.9 + this.wobblePhase[0])) * DEG;
      wantPitch += (this.aimErr[1] * far + wob * 0.6 * Math.sin(t * 2.7 + this.wobblePhase[1])) * DEG;
      // Spray control: pull down against recoil (CS 1.6 bullets fly at aim + 2 * punch).
      wantYaw -= p.punch[1] * 2 * DEG * this.skill.spray;
      wantPitch -= p.punch[0] * 2 * DEG * this.skill.spray;
      this.turnTowards(wantYaw, wantPitch, dt);

      const err = Math.hypot(wrapAngle(wantYaw - this.yaw), wantPitch - this.pitch);
      const tolerance = Math.atan2(0.35, dist) + 0.01 * far;
      // At range, only shoot once we've stopped (CS run spread would throw
      // the bullet metres off) and, with a pistol, once its accuracy has
      // come back since the last shot.
      const hspeed = Math.hypot(p.vel[0], p.vel[2]) / U;
      const settled = dist < LONG_RANGE || def?.pellets || def?.melee || (p.onGround && hspeed < stillSpeed(def));
      const pistolReady = dist < LONG_RANGE || def?.accuracy?.type !== 'pistol' || t - p.lastFire > 0.18 + dist * 0.006;
      const ready = t >= this.reactionUntil && err < tolerance * (dist > LONG_RANGE ? 1.1 : 1.5) && settled && pistolReady;
      this.braking = dist >= LONG_RANGE && !def?.pellets && !def?.melee && t >= this.reactionUntil - 0.15;

      // Scope a sniper rifle at range; zoom the AUG / SG 552 only far out.
      // Unscope snipers at point-blank range so they aren't stuck at scoped speed.
      if (def?.zoomLevels) {
        const zoomAt = def.scope ? 6 : 28;
        const unzoomAt = def.scope ? 4.5 : zoomAt - 6;
        if (p.zoom === 0 && dist > zoomAt && !p.resumeZoomAt && t >= p.deployEnd) cmd.alt = this.pressAlt();
        else if (p.zoom > 0 && dist < unzoomAt) cmd.alt = this.pressAlt();
        else this.altToggle = false;
      }

      // Track fired rounds accurately at any tick rate before deciding whether
      // to keep holding the trigger for this burst.
      if (p.lastFire > this.lastFireSeen) {
        this.lastFireSeen = p.lastFire;
        if (this.burstLeft > 0) {
          this.burstLeft--;
          // Pause long enough for the spray to reset; longer far out.
          if (this.burstLeft <= 0) {
            const reset = fightDist > LONG_RANGE ? 0.45 + Math.random() * 0.25 : (0.2 + Math.random() * 0.3) / this.skill.burst;
            this.burstPauseUntil = t + reset;
          }
        }
      }

      if (def?.melee) {
        wantFire = t >= this.reactionUntil && dist < def.melee.slash.range * U + 0.05;
      } else if (ready && w && w.clip > 0 && !p.reloading) {
        if (def.auto && !def.pellets && !def.scope) {
          if (t >= this.burstPauseUntil) {
            if (this.burstLeft <= 0) {
              if (def.spinUp) {
                this.burstLeft = Math.round(16 + Math.random() * 14);
              } else {
                // Far out, tap one to three: the first bullets of a burst are
                // the accurate ones.
                const n = dist > 30 ? 1 + Math.random() * 1.5 : dist > LONG_RANGE ? 2 + Math.random() * 2 : dist > 12 ? 4 + Math.random() * 4 : 8 + Math.random() * 8;
                this.burstLeft = Math.max(1, Math.round(n * (dist > LONG_RANGE ? 1 : this.skill.burst)));
              }
            }
            wantFire = true;
          }
        } else {
          wantFire = def.scope ? (p.zoom > 0 || dist < 6) && err < tolerance : true;
        }
      }

      // Cover or open ground? Push in the open only when there's an opening;
      // otherwise find something to hide behind and peek from it.
      if (t >= this.decideAt || this.engagedWith !== tgt.id) {
        if (this.engagedWith !== tgt.id) {
          this.engagedWith = tgt.id; this.engageRoll = Math.random(); this.pushing = false;
        }
        this.decideAt = t + 0.4;
        if (!this.pushing && this.seesOpening(tgt, dist, def)) { this.pushing = true; this.cover = null; }
      }
      if (this.cover && (this.cover.enemy !== tgt.id || t >= this.cover.until)) this.cover = null;
      if (!this.pushing && !this.cover && t >= this.coverSearchAt) {
        this.coverSearchAt = t + 1 + Math.random() * 0.6;
        this.cover = this.findCover(tgt, def);
      }

      // A sticky spot: hurt badly, or more than one of them on us. Some bots
      // (more of them the harder they are) break off to cover,
      // or just back away, instead of trading shots they'll lose.
      const sticky = !def?.melee && dist > 5 && (p.health < 30 || (this.enemiesSeen >= 2 && p.health < 50));
      if (this.escapeUntil && t >= this.escapeUntil) this.escapeUntil = 0;
      if (sticky && !this.escapeUntil && t >= this.escapeCheckAt) {
        this.escapeCheckAt = t + 2;
        if (Math.random() < this.skill.escape) {
          this.pushing = false;
          if (!this.cover) { this.cover = this.findCover(tgt, def); this.coverSearchAt = t + 1; }
          this.escapeUntil = t + (this.cover ? 2.5 : 1.6);
          this.escapeCheckAt = t + 7; // one break-off, then fight it out
        }
      }

      // Movement in a fight: stop to shoot accurately, strafe in between.
      const close = def?.pellets || ['uzi', 'p90', 'mac10', 'tmp'].includes(def?.id);
      if (this.cover) {
        const cm = this.coverStep(cmd, true, w, def);
        moveDir = cm.moveDir;
        cmd.duck = cm.duck;
        if (!cm.fireOk) wantFire = false;
        if (this.escapeUntil && this.cover?.phase === 'move' && moveDir) cmd.duck = false;
      } else if (this.escapeUntil) {
        // Nowhere to hide: back away at an angle, out of their aim.
        if (t >= this.strafeChangeAt) {
          this.strafeDir = Math.random() < 0.5 ? -1 : 1;
          this.strafeChangeAt = t + 0.6 + Math.random() * 0.6;
        }
        const f = forwardVec(this.yaw), r = rightVec(this.yaw);
        moveDir = this.spreadOut([-f[0] * 0.6 + r[0] * this.strafeDir, -f[2] * 0.6 + r[2] * this.strafeDir], 3.5, 1.2);
        const n = Math.hypot(moveDir[0], moveDir[1]) || 1;
        moveDir = [moveDir[0] / n, moveDir[1] / n];
        wantFire = false;
      } else if (def?.melee) {
        // Knife: run straight at them, weaving a little.
        const f = forwardVec(this.yaw), r = rightVec(this.yaw);
        const weave = Math.sin(t * 3 + this.wobblePhase[0]) * 0.35;
        moveDir = [f[0] + r[0] * weave, f[2] + r[2] * weave];
      } else if (wantFire || this.braking) {
        // Stop to shoot. Far out, counter-strafe: push against our own
        // momentum so the shot isn't fired on the move.
        moveDir = null;
        cmd.duck = (this.crouchFire || dist > 30) && dist > 15;
        if (this.braking) {
          const sp = Math.hypot(p.vel[0], p.vel[2]);
          if (sp > 0.8 && p.onGround) brake = [-p.vel[0] / sp, -p.vel[2] / sp];
        }
      } else {
        if (t >= this.strafeChangeAt) {
          this.strafeDir = Math.random() < 0.5 ? -1 : 1;
          this.strafeChangeAt = t + 0.35 + Math.random() * 0.6;
        }
        const r = rightVec(this.yaw);
        moveDir = [r[0] * this.strafeDir, r[2] * this.strafeDir];
        if ((close || this.pushing) && dist > 8) {
          const f = forwardVec(this.yaw);
          moveDir = [f[0] + r[0] * this.strafeDir * 0.5, f[2] + r[2] * this.strafeDir * 0.5];
        }
        // Don't fight shoulder to shoulder: one grenade, one spray.
        moveDir = this.spreadOut(moveDir, 3.5, 1.2);
      }
    } else if (this.holdCover(cmd, w, def, dt)) {
      // Behind cover, waiting to peek the enemy we just lost sight of.
    } else {
      // --- Roam / hunt / play the objective ---
      let goal = null;
      const obj = g.objective ? this.objective(cmd) : null;
      // The objective comes first: the bomb carrier, whoever is going for or
      // leading out hostages, and anyone running to a planted bomb don't
      // chase someone they've lost sight of, or stop for guns on the floor.
      const chase = obj?.critical ? 0.4 : obj?.urgent ? 1.5 : this.style.chase;
      // Guarding a planted bomb: don't chase anyone far from it.
      const tether = obj?.tether;
      const chaseOk = !tether || (this.lastSeenPos && Math.hypot(this.lastSeenPos[0] - tether.pos[0], this.lastSeenPos[2] - tether.pos[2]) < tether.r);
      if (this.lastSeenPos && t - this.lastSeenTime < chase && chaseOk) goal = this.lastSeenPos;
      else if (obj?.hold || obj?.idle) { goal = null; moveDir = null; this.path = []; }
      else if (obj?.goal) goal = obj.goal;
      if (goal !== this.lastSeenPos) this.investigating = false;
      // Nothing to do: wander somewhere of our own, and maybe hold it a while.
      let roaming = false;
      if (!goal && !obj?.hold && !obj?.idle) {
        if (t < this.holdUntil) {
          this.path = [];
          moveDir = null;
        } else {
          if (!this.roamGoal) { this.roamGoal = this.pickRoamGoal(); this.path = null; }
          goal = this.roamGoal;
          roaming = true;
          if (Math.hypot(goal[0] - p.pos[0], goal[2] - p.pos[2]) < 1.5) {
            const [a, b] = this.style.hold;
            const holdMul = this.plan().name === 'hold' ? 2 : this.plan().name === 'push' ? 0.4 : 1;
            this.holdUntil = t + (a + Math.random() * (b - a)) * holdMul;
            this.holdYaw = this.yaw + (Math.random() < 0.5 ? -1 : 1) * (0.6 + Math.random() * 1.6);
            this.roamGoal = null;
            goal = null;
            this.path = [];
          }
        }
      } else {
        this.roamGoal = null;
        this.holdUntil = 0;
      }
      // A better gun on the ground beats hunting.
      const drop = this.dropGoal && !obj?.critical ? g.drops.find((d) => d.id === this.dropGoal) : null;
      if (this.dropGoal && !drop && !obj?.critical) { this.dropGoal = null; this.path = null; }
      if (drop) {
        goal = drop.pos;
        const dd = Math.hypot(drop.pos[0] - p.pos[0], drop.pos[2] - p.pos[2]);
        if (g.canPickup(p, drop)) cmd.actions = [{ type: 'pickup', id: drop.id }];
        else if (dd < 3) { moveDir = [(drop.pos[0] - p.pos[0]) / dd, (drop.pos[2] - p.pos[2]) / dd]; this.path = []; }
      }
      if (obj?.hold) {
        // Planting or defusing: stand still with the key held.
      } else if (goal && !moveDir) {
        const gx = goal[0], gz = goal[2] ?? goal[1];
        const goalDist2 = (gx - p.pos[0]) * (gx - p.pos[0]) + (gz - p.pos[2]) * (gz - p.pos[2]);
        const goalMoved = !this.pathGoal || (gx - this.pathGoal[0]) * (gx - this.pathGoal[0]) + (gz - this.pathGoal[1]) * (gz - this.pathGoal[1]) > 4;
        const exhausted = this.path && this.pathIdx >= this.path.length;
        const needPath = (!this.path && t >= this.pathFailUntil) ||
          (goalMoved && (exhausted || t >= this.repathAt)) ||
          (exhausted && goalDist2 > 1.0 && t >= this.pathFailUntil && t >= this.repathAt) ||
          (t >= this.repathStaticAt && goalDist2 > 1.0);
        if (needPath) {
          const found = this.routeTo(goal, drop ? false : obj?.detour ?? !obj?.urgent, !!obj?.walkOnly);
          this.pathIdx = 0;
          this.pathGoal = [gx, gz];
          this.repathAt = t + (drop ? 1 : roaming ? 8 : 1.5);
          this.repathStaticAt = t + (drop ? 2 : roaming ? 8 : 6 + Math.random() * 2);
          if (found) {
            this.path = found;
          } else {
            // Back off on unreachable goals instead of retrying A* every 120 Hz tick.
            this.path = [];
            this.pathFailUntil = t + 1.5;
            if (goal === this.lastSeenPos) this.lastSeenPos = null;
            if (roaming) this.roamGoal = null;
          }
        }
      }
      let travel = false;
      if (!moveDir && !obj?.hold && this.path && this.pathIdx < this.path.length) {
        const wp = this.path[this.pathIdx];
        const dx = wp[0] - p.pos[0], dz = wp[1] - p.pos[2];
        const d = Math.hypot(dx, dz);
        // Move on to the next waypoint once close, but only if the way there
        // is clear from where we actually stand; otherwise we'd cut the
        // corner into whatever the path was steering around.
        const next = this.path[this.pathIdx + 1];
        let nextClear = false;
        if (next && d < 2 && !(next[3] & WP_JUMP)) {
          if (this._nextClearPath === this.path && this._nextClearIdx === this.pathIdx && t < this._nextClearAt) {
            nextClear = this._nextClearVal;
          } else {
            nextClear = this.nav.walkable(p.pos[0], p.pos[2], next[0], next[1], p.pos[1]);
            this._nextClearPath = this.path;
            this._nextClearIdx = this.pathIdx;
            this._nextClearAt = t + 0.08;
            this._nextClearVal = nextClear;
          }
        }
        // A ledge to jump up onto (the roof from the top of a ladder): jump
        // as we reach its foot. A duct or a low ceiling: crouch through it.
        const flags = wp[3] ?? 0;
        if ((flags & WP_JUMP) && d < 1.3 && p.onGround && wp[2] - p.pos[1] > 0.3) this.jumpNext = true;
        if ((flags & WP_CROUCH) || (next && (next[3] & WP_CROUCH) && d < 1.2) || this.nav.crouchAt(p.pos[0], p.pos[2], p.pos[1])) cmd.duck = true;
        // A waypoint up a ledge isn't reached until we're on top of it, nor
        // one down a hole (a skylight, a vent) until we've dropped in.
        const onLevel = wp[2] === undefined || Math.abs(p.pos[1] - wp[2]) < 0.7;
        if (d < 0.6 && onLevel && (!next || d < 0.15 || nextClear)) this.pathIdx++;
        else if (d > 0.01) {
          let dir = [dx / d, dz / d];
          // Round the corner: start bending towards the next waypoint as we
          // get close, instead of walking to the point and pivoting.
          if (nextClear) {
            const nx = next[0] - p.pos[0], nz = next[1] - p.pos[2], nd = Math.hypot(nx, nz) || 1;
            const k = 1 - d / 2;
            const bx = dir[0] * (1 - k) + (nx / nd) * k, bz = dir[1] * (1 - k) + (nz / nd) * k;
            const bl = Math.hypot(bx, bz);
            if (bl > 0.1) dir = [bx / bl, bz / bl];
          }
          moveDir = this.spreadOut(dir, 2.2, 0.6);
          travel = true;
        }
        // Reached the detour point: next repath goes straight to the goal.
        if (this.via && Math.hypot(this.via[0] - p.pos[0], this.via[1] - p.pos[2]) < 2) this.via = 'done';
      }
      // Pace: everyone moves at their own rhythm. Careful roles and slow
      // plans walk quietly (shift) now and then, or stop for a moment to
      // check an angle; nobody does that when the objective is urgent or
      // they're chasing someone down.
      const hurry = obj?.urgent || drop || goal === this.lastSeenPos || (g.objective === 'bomb' && g.bomb.state === 'planted') || obj?.escort;
      if (travel) {
        if (t < this.startAt) { moveDir = null; travel = false; }
        else {
          if (t >= this.paceUntil) {
            const aggr = this.aggression();
            const walkChance = hurry ? 0 : { anchor: 0.35, lurk: 0.5, flank: 0.25, support: 0.2, rush: 0.05 }[this.role] * (1.4 - aggr);
            this.walking = Math.random() < walkChance;
            this.paceUntil = t + 1.5 + Math.random() * 4;
            if (!hurry && Math.random() < 0.25 * (1.2 - aggr)) {
              this.pauseUntil = t + 0.3 + Math.random() * 1.1;
              this.pauseYaw = this.yaw + (Math.random() < 0.5 ? -1 : 1) * (0.5 + Math.random() * 1.2);
            }
          }
          if (t < this.pauseUntil && !hurry) { moveDir = null; travel = false; }
          else cmd.walk = this.walking && !hurry;
        }
      }
      // Look where we walk, or towards the last thing we saw.
      let lookYaw = this.yaw;
      if (t < this.pauseUntil && !moveDir) {
        lookYaw = this.pauseYaw;
      } else if (t < this.holdUntil) {
        // Holding: sweep slowly across the angle we picked.
        lookYaw = this.holdYaw + Math.sin(t * 0.7 + this.wobblePhase[0]) * 0.5;
      } else if (goal && t - this.lastSeenTime < 2) {
        lookYaw = Math.atan2(-(goal[0] - p.pos[0]), -(goal[2] - p.pos[2]));
      } else if (obj?.look && !moveDir) {
        // In position: watch the bomb (or the carrier's way ahead).
        lookYaw = Math.atan2(-(obj.look[0] - p.pos[0]), -(obj.look[1] - p.pos[2])) + Math.sin(t * 0.6 + this.wobblePhase[0]) * 0.35;
        if (obj.duck && !p.reloading) cmd.duck = true;
      } else if (moveDir) {
        lookYaw = Math.atan2(-moveDir[0], -moveDir[1]);
        // Glance off to the side now and then while moving.
        if (t >= this.glanceNext) {
          this.glanceOff = (Math.random() < 0.5 ? -1 : 1) * (0.4 + Math.random() * 0.9);
          this.glanceUntil = t + 0.35 + Math.random() * 0.7;
          this.glanceNext = this.glanceUntil + this.glanceEvery * (0.5 + Math.random());
        }
        if (t < this.glanceUntil) lookYaw += this.glanceOff;
        lookYaw += Math.sin(t * 1.3 + this.wobblePhase[1]) * 0.08;
      }
      this.turnTowards(lookYaw, 0, dt, 0.5);
      if (travel) moveDir = this.steer(moveDir, dt);
      else this.travelDir = null;
      if (w && !p.reloading && w.clip < WEAPONS[w.id].clip * 0.5 && w.reserve > 0) cmd.reload = true;
      this.burstLeft = 0;
      this.lastFireSeen = p.lastFire;
      if (def?.zoomLevels && p.zoom > 0) cmd.alt = this.pressAlt();
    }

    // Grenades: maybe start a throw, and if one is under way it takes over
    // the hands and the aim.
    if (this.nadeThrow) {
      wantFire = false;
    } else if (tgt && tgt.alive && this.targetVisible && fightDist < Infinity) {
      this.considerNade(tgt, fightDist, false);
    } else if (this.lastSeenPos && t - this.lastSeenTime < 4 && t - this.lastSeenTime > 0.6) {
      const d = Math.hypot(this.lastSeenPos[0] - p.pos[0], this.lastSeenPos[2] - p.pos[2]);
      this.considerNade(null, d, true);
    }
    if (this.escapeUntil && !this.nadeThrow && p.weapons.smoke?.clip > 0 && tgt && this.smokeTried !== this.escapeUntil) {
      // Breaking off: smoke the space between us and them.
      this.smokeTried = this.escapeUntil;
      const k = Math.min(0.5, 6 / Math.max(1, fightDist));
      this.startNade('smoke', [p.pos[0] + (tgt.pos[0] - p.pos[0]) * k, p.pos[1], p.pos[2] + (tgt.pos[2] - p.pos[2]) * k]);
    }
    if (this.nadeThrow) {
      this.nadeStep(cmd, dt);
      if (this.nadeThrow?.phase === 'pin') moveDir = null;
    } else if (def?.grenade) {
      // A grenade in hand we didn't mean to throw: put a gun back in hand.
      wantFire = false;
      if (!p.nadeRedrawAt) cmd.slot = ['primary', 'secondary'].find((s) => weaponValue(p.weapons[s]) > 0) ?? 'melee';
    }

    // In the air a gun is wildly inaccurate (CS air spread): hold fire until
    // we land, unless they're right in front of us.
    if (wantFire && !p.onGround && !p.swimming && !def?.melee && fightDist > 4) wantFire = false;

    // Hostages cost money to kill: hold fire while one is in the way.
    if (wantFire && tgt && g.hostages.length && this.hostageInLine(tgt)) wantFire = false;

    // --- Fire control ---
    if (wantFire) {
      if (def.auto && !def.pellets && !def.scope) {
        cmd.fire = true;
      } else {
        // Semi-auto: tap.
        this.fireToggle = !this.fireToggle;
        cmd.fire = this.fireToggle;
      }
    }

    // --- Movement to cmd ---
    if (brake && !moveDir) {
      const f = forwardVec(this.yaw), r = rightVec(this.yaw);
      cmd.fwd = Math.max(-1, Math.min(1, brake[0] * f[0] + brake[1] * f[2]));
      cmd.side = Math.max(-1, Math.min(1, brake[0] * r[0] + brake[1] * r[2]));
    }
    if (moveDir) {
      const f = forwardVec(this.yaw), r = rightVec(this.yaw);
      cmd.fwd = Math.max(-1, Math.min(1, moveDir[0] * f[0] + moveDir[1] * f[2]));
      cmd.side = Math.max(-1, Math.min(1, moveDir[0] * r[0] + moveDir[1] * r[2]));
      // Stuck detection.
      const speed = Math.hypot(p.vel[0], p.vel[2]);
      if (speed < 0.6) this.stuckTime += dt; else this.stuckTime = 0;
      if (this.stuckTime > 0.7) {
        this.stuckTime = 0;
        this.repathAt = 0;
        this.path = null;
        // Players are solid: if someone is in the way, step round them
        // rather than hopping into their back.
        let blocker = false;
        for (const o of g.players) {
          if (o === p || !o.alive) continue;
          const bdx = o.pos[0] - p.pos[0], bdz = o.pos[2] - p.pos[2];
          if (bdx * bdx + bdz * bdz < 1.69) { blocker = true; break; }
        }
        if (blocker) { this.sidestepUntil = g.time + 0.6; this.sidestepDir = Math.random() < 0.5 ? -1 : 1; }
        else this.jumpNext = true;
      }
      if (this.sidestepUntil > this.game.time) { cmd.side = this.sidestepDir; cmd.fwd *= 0.3; }
    }
    if (this.jumpNext && p.onGround) { cmd.jump = true; this.jumpNext = false; }

    cmd.yaw = this.yaw;
    cmd.pitch = this.pitch;
    return cmd;
  }

  // Take the bomb out (it has to be in hand) and hold use to plant it.
  armBomb(cmd) {
    if (this.p.active !== 'c4') cmd.slot = 'c4';
    cmd.use = true;
  }

  // What the objective wants from us right now. Returns { goal: [x, y, z] }
  // to walk somewhere, { hold: true } to stand and hold the use key, or null.
  // Sets cmd.use as needed. urgent: drop the hunt sooner to get back to it.
  objective(cmd) {
    const g = this.game, p = this.p, t = g.time;
    if (g.round.state !== 'live' && g.round.state !== 'freeze') return null;
    const plan = this.plan();
    const b = g.bomb;
    const sites = g.map._siteKeys ?? (g.map._siteKeys = Object.keys(g.map.sites ?? {}));
    const [idx, n] = this.teamIndex();
    const late = g.round.endsAt - t < 35; // no time left for slow plans
    const waiting = !late && t < plan.goAt; // slow / fake plans before they commit
    if (g.objective === 'bomb') {
      if (p.team === 'red') {
        if (b.state === 'carried' && b.carrier === p.id) {
          if (canPlant(g, p) || p.task?.kind === 'plant') {
            // Inside the site: walk a bit further in, then plant.
            if (p.task || this.objSpotKey === 'plant-here') { this.armBomb(cmd); return { hold: true }; }
            if (this.objSpotKey !== 'plant') this.pickSpot('plant', g.map.sites[g.plan], 0.25);
            if (Math.hypot(this.objSpot[0] - p.pos[0], this.objSpot[1] - p.pos[2]) < 1.2 && siteAt(g.map, p.pos)) {
              this.objSpotKey = 'plant-here';
              this.armBomb(cmd);
              return { hold: true };
            }
            return { goal: [this.objSpot[0], this.objSpot[2] ?? 0, this.objSpot[1]], urgent: true, critical: true };
          }
          // Slow and fake plans: the bomb waits in the middle until the call.
          if (waiting) return { goal: this.spotGoal('mid', this.midRect(8), 0, 10) };
          this.pickSpot('plant', g.map.sites[g.plan], 0.25);
          return { goal: [this.objSpot[0], this.objSpot[2] ?? 0, this.objSpot[1]], urgent: plan.name === 'rush' || late, detour: this.lane(), critical: true };
        }
        // Dropped bomb: the two of us nearest go and get it, the rest carry on.
        if (b.state === 'dropped' && this.nearestTo(b.pos) < 2) return { goal: b.pos, urgent: true, critical: true };
        if (b.state === 'planted') return this.postPlant(b);
        const site = g.map.sites[g.plan];
        let other = null;
        for (let i = 0; i < sites.length; i++) if (sites[i] !== g.plan) { other = sites[i]; break; }
        // Someone else has the bomb: the bot nearest to them sticks close
        // and covers them on the way in (not on split or spread plays,
        // where everyone takes their own way).
        const carrier = b.state === 'carried' ? g.getPlayer(b.carrier) : null;
        if (carrier?.alive && !siteAt(g.map, carrier.pos) && plan.name !== 'split' && plan.name !== 'spread' &&
          this.role !== 'lurk' && this.nearestTo(carrier.pos, (a) => a.p !== carrier && a.role !== 'lurk') === 0) {
          const f = forwardVec(carrier.yaw);
          const d = Math.hypot(carrier.pos[0] - p.pos[0], carrier.pos[2] - p.pos[2]);
          if (d < 3.5) return { goal: null, idle: true, look: [carrier.pos[0] + f[0] * 20, carrier.pos[2] + f[2] * 20] };
          return { goal: [carrier.pos[0] - f[0] * 2.5, 0, carrier.pos[2] - f[2] * 2.5], urgent: d > 12, detour: false, escort: true };
        }
        switch (plan.name) {
          case 'rush':
            return { goal: this.spotGoal('rush' + g.plan, site, 0.15, 6), urgent: true, detour: this.lane() };
          case 'split':
            // Two groups, each round its own side, meeting on the site.
            return { goal: this.spotGoal('split' + g.plan, site, 0.15, 10), detour: idx % 2 ? plan.flip : -plan.flip };
          case 'fake':
            if (waiting && other) return { goal: this.spotGoal('fake' + other, g.map.sites[other], 0.15, 8), detour: false };
            return { goal: this.spotGoal('hit' + g.plan, site, 0.15, 10), urgent: true, detour: this.lane() };
          case 'slow':
            if (waiting) return { goal: this.spotGoal('mid', this.midRect(14), 0, 9) };
            return { goal: this.spotGoal('hit' + g.plan, site, 0.15, 10), detour: this.lane() };
          case 'spread':
            // Lurkers hang around the other site for a while to catch
            // rotators; everyone else takes their own way in.
            if (this.role === 'lurk' && other && t < g.round.freezeEnd + 35) {
              return { goal: this.spotGoal('lurk' + other, g.map.sites[other], 0.2, 12) };
            }
            return { goal: this.spotGoal('escort' + g.plan, site, 0.15, 10), detour: this.lane() };
          default: // execute: everyone onto the site together, each by its own way
            return { goal: this.spotGoal('escort' + g.plan, site, 0.15, 10), detour: this.lane() };
        }
      }
      // Blue.
      if (b.state === 'planted') {
        if (p.task?.kind === 'defuse' || canDefuse(g, p)) { cmd.use = true; return { hold: true, urgent: true }; }
        return { goal: b.pos, urgent: true, critical: true };
      }
      // Someone called where Red is: most of the other site rotates over.
      if (plan.called && t - plan.calledAt < 20 && this.role !== 'anchor' && this.rotateRoll < 0.75) {
        return { goal: this.spotGoal('rotate' + plan.called, g.map.sites[plan.called], 0.2, 10), urgent: true, detour: false };
      }
      let site = sites[idx % sites.length];
      switch (plan.name) {
        case 'stack': {
          const heavy = Math.ceil(n * 0.65);
          site = idx < heavy ? plan.site : sites.find((k) => k !== plan.site) ?? plan.site;
          break;
        }
        case 'push':
          // One or two go to meet them in the middle, then fall back.
          if (idx < (n >= 4 ? 2 : 1) && t < plan.pushFor) return { goal: this.spotGoal('push', this.midRect(12), 0, 8) };
          break;
        case 'retake':
          // One on each site; the rest wait in between to retake.
          if (idx >= sites.length) return { goal: this.spotGoal('between', this.betweenRect(), 0, 10) };
          break;
        default: // even: everyone holds a site (the objective comes first)
      }
      return { goal: this.spotGoal('hold' + site, g.map.sites[site], 0.2, 12) };
    }
    // Hostage rescue.
    let liveCount = 0;
    let firstFree = null, follow = null;
    let mineCount = 0, lag = false;
    for (let i = 0; i < g.hostages.length; i++) {
      const h = g.hostages[i];
      if (h.state === 'rescued' || h.state === 'dead') continue;
      liveCount++;
      if (h.state === 'idle') { if (!firstFree) firstFree = h; }
      else if (h.state === 'follow') {
        if (!follow) follow = h;
        if (h.leader === p.id) {
          mineCount++;
          const dx = h.pos[0] - p.pos[0], dz = h.pos[2] - p.pos[2];
          if (dx * dx + dz * dz > 49) lag = true;
        }
      }
    }
    const nthLive = (k) => {
      if (!liveCount) return null;
      let target = k % liveCount;
      for (let i = 0; i < g.hostages.length; i++) {
        const h = g.hostages[i];
        if (h.state === 'rescued' || h.state === 'dead') continue;
        if (target-- === 0) return h;
      }
      return null;
    };
    if (p.team === 'blue') {
      // Pick up any free hostage within reach on the way.
      const near = hostageInReach(g, p);
      if (near && near.state === 'idle') {
        this.useToggle = !this.useToggle;
        cmd.use = this.useToggle;
      }
      if (mineCount) {
        // Lead them home, waiting for anyone falling behind.
        if (firstFree && mineCount < 2 && near) return { goal: firstFree.pos, urgent: true, critical: true };
        if (lag) return { hold: true };
        // Home by a way the hostages can walk: no ledges to jump, no ducts.
        this.pickSpot('rescue', g.map.rescue[0], 0.3, 30);
        return { goal: [this.objSpot[0], this.objSpot[2] ?? 0, this.objSpot[1]], urgent: true, critical: true, walkOnly: true };
      }
      if (plan.name === 'slow' && waiting) {
        this.hostageGoal = null;
        return { goal: this.spotGoal('mid', this.midRect(14), 0, 9) };
      }
      if (firstFree) {
        // Go for the nearest hostage nobody else on the team is going for.
        const team = this.team();
        let bestH = null, bestD = Infinity;
        for (let i = 0; i < g.hostages.length; i++) {
          const h = g.hostages[i];
          if (h.state !== 'idle') continue;
          let taken = false;
          for (let j = 0; j < team.length; j++) {
            const ally = team[j];
            if (ally !== this && ally.hostageGoal === h.id) { taken = true; break; }
          }
          const d = Math.hypot(h.pos[0] - p.pos[0], h.pos[2] - p.pos[2]) + (taken ? 25 : 0);
          if (d < bestD) { bestD = d; bestH = h; }
        }
        if (bestH) {
          this.hostageGoal = bestH.id;
          if (plan.name === 'split') return { goal: bestH.pos, detour: idx % 2 ? plan.flip : -plan.flip, critical: true };
          return { goal: bestH.pos, urgent: true, detour: this.lane(), critical: true };
        }
      }
      this.hostageGoal = null;
      // Nothing to do for the hostages: push toward them anyway.
      const h = nthLive(idx);
      return h ? { goal: h.pos, detour: this.lane() } : null;
    }
    // Red: guard the hostages, one or two of us on each, moving around them
    // now and then. A rusher with enough teammates goes hunting instead.
    if (follow) return { goal: follow.pos, urgent: true };
    if (plan.name === 'forward' && idx % 2 && n >= 2) return { goal: this.spotGoal('fwd', this.midRect(14), 0, 10) };
    // A rusher with enough teammates holds a forward angle instead of
    // wandering off: the hostages come first.
    if (plan.name === 'guard' && this.role === 'rush' && n >= 3) return { goal: this.spotGoal('fwd', this.midRect(14), 0, 10) };
    const h = nthLive(idx);
    if (!h) return null;
    const r = plan.name === 'ambush' ? 4 : 8;
    return { goal: this.spotGoal('guard' + h.id, { min: [h.pos[0] - r, h.pos[2] - r], max: [h.pos[0] + r, h.pos[2] + r] }, 0, 7) };
  }

  // This bot's way in for the round, as a routeTo detour: false (the
  // straight way), or round the left or right of it. Dealt out by place in
  // the team so a team splits across all three ways, and reshuffled each
  // round, so the bots don't all file down the same corridor.
  // Is a live hostage close to our line of fire at the target (in front of
  // it, or right behind it where a miss or a bullet through would land)?
  hostageInLine(tgt) {
    const g = this.game, p = this.p;
    const eye = g.eyePos(p);
    const ex = tgt.pos[0] - eye[0], ey = tgt.pos[1] + 1.1 - eye[1], ez = tgt.pos[2] - eye[2];
    const len2 = ex * ex + ey * ey + ez * ez || 1;
    for (const h of g.hostages) {
      if (!h.alive) continue;
      const hx = h.pos[0] - eye[0], hy = h.pos[1] + 1 - eye[1], hz = h.pos[2] - eye[2];
      const k = (hx * ex + hy * ey + hz * ez) / len2;
      if (k <= 0 || k > 1.25) continue;
      const dx = hx - ex * k, dy = hy - ey * k, dz = hz - ez * k;
      // Wider far out, where our aim wobbles and the spread opens up.
      const slack = 0.65 + 0.025 * Math.sqrt(len2) * k;
      if (Math.hypot(dx, dz) < slack && Math.abs(dy) < 1.1 + slack - 0.65) return true;
    }
    return false;
  }

  lane() {
    const plan = this.plan();
    if (this.laneKey !== plan.key || this.lanePlan !== plan) {
      const [idx] = this.teamIndex();
      const k = (idx + (plan.laneShift ?? 0)) % 3;
      this.laneKey = plan.key;
      this.lanePlan = plan;
      this.laneVal = k === 0 ? false : k === 1 ? plan.flip : -plan.flip;
    }
    return this.laneVal;
  }

  // pickSpot, as a goal for the path finder.
  spotGoal(key, rect, inset, keep) {
    this.pickSpot(key, rect, inset, keep);
    return [this.objSpot[0], this.objSpot[2] ?? 0, this.objSpot[1]];
  }

  // A square of half-size r around the middle of the map.
  midRect(r) {
    const [x, z] = mapMiddle(this.game.map);
    return { min: [x - r, z - r], max: [x + r, z + r] };
  }

  // Halfway between the bomb sites and Blue's base: where retakers wait.
  betweenRect() {
    const m = this.game.map;
    const rects = Object.values(m.sites);
    let x = 0, z = 0;
    for (const r of rects) { x += (r.min[0] + r.max[0]) / 2; z += (r.min[1] + r.max[1]) / 2; }
    x /= rects.length; z /= rects.length;
    const bs = m.teamSpawns?.blue;
    if (bs?.length) {
      let bx = 0, bz = 0;
      for (const s of bs) { bx += (s.pos ?? s)[0]; bz += (s.pos ?? s)[2]; }
      x = (x + bx / bs.length) / 2; z = (z + bz / bs.length) / 2;
    }
    return { min: [x - 6, z - 6], max: [x + 6, z + 6] };
  }

  // How keen this bot is to fight in the open: the team plan, the role, and
  // a mood rolled each life.
  aggression() {
    const plan = this.plan();
    const role = { rush: 0.25, flank: 0.05, anchor: -0.25, support: 0, lurk: -0.1 }[this.role] ?? 0;
    return Math.max(0, Math.min(1, plan.aggr + role + this.mood));
  }

  plan() {
    const g = this.game;
    return teamPlan(g, g.mode === 'teams' ? this.p.team : this.p.id);
  }

  // Is there a reason to fight this enemy in the open instead of from cover?
  seesOpening(tgt, dist, def) {
    const p = this.p;
    if (def?.melee || dist < 4.5) return true;
    if (tgt.health <= 30 || tgt.reloading) return true;
    // Looking the other way.
    const ofx = -Math.sin(tgt.yaw), ofz = -Math.cos(tgt.yaw);
    const dx = p.pos[0] - tgt.pos[0], dz = p.pos[2] - tgt.pos[2];
    if ((dx * ofx + dz * ofz) / (Math.hypot(dx, dz) || 1) < 0.3) return true;
    // Two or more of us already on it, and we're healthy.
    if (p.health > 50 && this.game.mode === 'teams') {
      let on = 0;
      for (const b of this.team()) if (b !== this && b.targetVisible && b.target === tgt.id) if (++on >= 2) return true;
    }
    // Close-range guns want to close the gap.
    if ((def?.pellets || def?.id === 'uzi' || def?.id === 'p90') && dist < 12) return this.engageRoll < 0.7;
    // Otherwise it's down to temperament, rolled once per fight.
    return this.engageRoll < this.aggression() * 0.45;
  }

  // Somewhere close, walkable in a straight line, that `tgt` can't see:
  // either low cover (crouch to hide, stand to shoot) or full cover with a
  // peek spot a step to the side. Null if there's nothing near.
  findCover(tgt, def) {
    const g = this.game, p = this.p, nav = this.nav, world = g.world;
    const ex = tgt.pos[0], ey = tgt.pos[1] + (tgt.ducked ? DUCK_EYE : STAND_EYE), ez = tgt.pos[2];
    const d0 = Math.hypot(ex - p.pos[0], ez - p.pos[2]) || 1;
    const ux = (ex - p.pos[0]) / d0, uz = (ez - p.pos[2]) / d0;
    const taken = [];
    for (const b of this.team()) if (b !== this && b.cover?.spot) taken.push(b.cover.spot);
    const seen = (x, y, z) => world.visible(ex, ey, ez, x, y, z);
    let best = null, bestScore = -Infinity;
    const a0 = Math.random() * Math.PI * 2;
    for (const r of [1, 2, 3.2, 4.6, 6]) {
      for (let k = 0; k < 12; k++) {
        const a = a0 + (k * Math.PI) / 6;
        const ca = Math.cos(a), sa = Math.sin(a);
        const [ci, cj] = nav.cellOf(p.pos[0] + ca * r, p.pos[2] + sa * r);
        if (!nav.isMain(ci, cj, p.pos[1])) continue;
        const [x, z] = nav.cellCenter(ci, cj);
        const de2 = (ex - x) * (ex - x) + (ez - z) * (ez - z);
        if (de2 < 36) continue;
        const de = Math.sqrt(de2);
        // Upper-bound score check before expensive walkable + visible raycasts.
        let baseScore = -r - Math.max(0, ca * ux + sa * uz) * r * 0.8;
        if (def?.scope) baseScore += Math.min(de, 40) * 0.05;
        if (def?.pellets) baseScore -= de * 0.1;
        for (let ti = 0; ti < taken.length; ti++) {
          const o = taken[ti];
          const tdx = o[0] - x, tdz = o[1] - z;
          if (tdx * tdx + tdz * tdz < 6.25) baseScore -= 6;
        }
        if (baseScore + 0.6 <= bestScore) continue;
        const fy = nav.floorAt(x, z, p.pos[1]);
        if (Math.abs(fy - p.pos[1]) > 1.5 || !nav.walkable(p.pos[0], p.pos[2], x, z, p.pos[1])) continue;
        const standSeen = seen(x, fy + STAND_EYE, z);
        let low = false, peek = null;
        if (standSeen) {
          // Low cover: ducked head and body hidden.
          if (baseScore <= bestScore) continue;
          if (seen(x, fy + DUCK_EYE, z) || seen(x, fy + 0.6, z)) continue;
          low = true;
        } else {
          if (seen(x, fy + 1.1, z)) continue;
          // Full cover: a step to either side should see them.
          const vx = (ex - x) / de, vz = (ez - z) / de;
          const side = Math.random() < 0.5 ? 1 : -1;
          for (const sgn of [side, -side]) {
            for (const step of [0.9, 1.5]) {
              const qx = x - vz * sgn * step, qz = z + vx * sgn * step;
              const [qi, qj] = nav.cellOf(qx, qz);
              if (!nav.isMain(qi, qj, fy) || !nav.walkable(x, z, qx, qz, fy)) continue;
              if (seen(qx, nav.floorAt(qx, qz, fy) + STAND_EYE, qz)) { peek = [qx, qz]; break; }
            }
            if (peek) break;
          }
          if (!peek) continue;
        }
        const score = low ? baseScore : baseScore + 0.6;
        if (score > bestScore) { bestScore = score; best = { spot: [x, z], peek, low }; }
      }
    }
    if (!best) return null;
    const t = g.time;
    return {
      ...best, enemy: tgt.id, phase: 'move', phaseUntil: t + 3,
      until: t + 7 + Math.random() * 6, peeks: 0, maxPeeks: 2 + Math.floor(Math.random() * 3),
      hurtAt: p.lastHurtTime,
    };
  }

  // One tick of the hide / peek cycle. Returns { moveDir, duck, fireOk }.
  coverStep(cmd, visible, w, def) {
    const c = this.cover, p = this.p, t = this.game.time;
    const goTo = (pt, near) => {
      const dx = pt[0] - p.pos[0], dz = pt[1] - p.pos[2], d = Math.hypot(dx, dz);
      return d > near ? [dx / d, dz / d] : null;
    };
    const hide = () => {
      c.phase = 'hide';
      c.phaseUntil = t + 0.5 + Math.random() * (1.4 - this.aggression());
      c.hurtAt = p.lastHurtTime;
      if (++c.peeks >= c.maxPeeks) c.until = Math.min(c.until, t + 0.3);
    };
    if (c.phase === 'move') {
      const dir = goTo(c.spot, 0.3);
      if (!dir || t >= c.phaseUntil) { c.phase = 'hide'; c.phaseUntil = t + 0.3 + Math.random() * 0.8; }
      // Duck behind low cover as we get there; shoot only if it's right here.
      const near = Math.hypot(c.spot[0] - p.pos[0], c.spot[1] - p.pos[2]);
      return { moveDir: dir, duck: c.low && near < 1, fireOk: near < 0.6 && !c.low };
    }
    if (c.phase === 'hide') {
      // Still in their sight while hiding (they moved, or the cover was
      // worse than it looked): this spot is no good, find another.
      const at = Math.hypot(c.spot[0] - p.pos[0], c.spot[1] - p.pos[2]) < 0.5 && (!c.low || p.ducked);
      if (visible && at) {
        c.exposedSince ??= t;
        if (t - c.exposedSince > 0.25) { this.cover = null; this.coverSearchAt = 0; return { moveDir: null, duck: false, fireOk: true }; }
      } else c.exposedSince = null;
      if (w && !def?.melee && !p.reloading && w.clip < WEAPONS[w.id].clip * 0.6 && w.reserve > 0) cmd.reload = true;
      if (t >= c.phaseUntil && !p.reloading) {
        c.phase = 'peek';
        c.phaseUntil = t + 0.8 + Math.random() * 1.2 + this.aggression() * 0.8;
        c.hurtAt = p.lastHurtTime;
      }
      return { moveDir: goTo(c.spot, 0.25), duck: c.low, fireOk: false };
    }
    // Peek: stand up, or step out to the side.
    const hurt = p.lastHurtTime > c.hurtAt && p.health < 70;
    if (hurt || t >= c.phaseUntil || (w && !def?.melee && w.clip === 0)) {
      hide();
      return { moveDir: goTo(c.spot, 0.25), duck: c.low, fireOk: false };
    }
    if (!visible && t > c.phaseUntil - 0.4) c.until = Math.min(c.until, t + 1.5); // nobody there any more
    const dir = c.low ? null : goTo(c.peek, 0.2);
    return { moveDir: dir, duck: false, fireOk: !dir || visible };
  }

  // Lost sight of the enemy while using cover: keep the cycle going for a
  // while, watching where they were. False when there's no cover to work, or
  // the objective needs us now.
  holdCover(cmd, w, def, dt) {
    const g = this.game, p = this.p, t = g.time;
    const c = this.cover;
    if (!c) return false;
    const urgent = p.task || (g.objective === 'bomb' && g.bomb.state === 'planted' && p.team === 'blue') ||
      (g.objective === 'bomb' && g.bomb.carrier === p.id && canPlant(g, p)) ||
      (g.objective === 'hostage' && g.hostages.some((h) => h.state === 'follow' && h.leader === p.id));
    const enemy = g.getPlayer(c.enemy);
    if (urgent || t >= c.until || !enemy?.alive || t - this.lastSeenTime > 5) { this.cover = null; return false; }
    const cm = this.coverStep(cmd, false, w, def);
    cmd.duck = cm.duck;
    if (cm.moveDir) {
      const f = forwardVec(this.yaw), r = rightVec(this.yaw);
      cmd.fwd = Math.max(-1, Math.min(1, cm.moveDir[0] * f[0] + cm.moveDir[1] * f[2]));
      cmd.side = Math.max(-1, Math.min(1, cm.moveDir[0] * r[0] + cm.moveDir[1] * r[2]));
    }
    const lp = this.lastSeenPos ?? enemy.pos;
    const eye = g.eyePos(p);
    const dx = lp[0] - eye[0], dz = lp[2] - eye[2];
    this.turnTowards(Math.atan2(-dx, -dz), Math.atan2(lp[1] + 1.4 - eye[1], Math.hypot(dx, dz)), dt);
    this.burstLeft = 0;
    return true;
  }

  // Our place among the team's bots (by id) and how many there are, so jobs
  // can be dealt out evenly whatever the ids are.
  teamIndex() {
    const team = this.team();
    const i = team.indexOf(this);
    // Dead (not in the list): counted as if we were, like before.
    if (i >= 0) return [i, team.length];
    return [team.filter((b) => b.p.id < this.p.id).length, team.length + 1];
  }

  // How many of our team's bots (passing `filter`) are closer to pos than we
  // are. 0 means we're the nearest.
  nearestTo(pos, filter = null) {
    const p = this.p;
    const d0 = Math.hypot(pos[0] - p.pos[0], pos[2] - p.pos[2]);
    let n = 0;
    for (const a of this.team()) {
      if (a === this || (filter && !filter(a))) continue;
      if (Math.hypot(pos[0] - a.p.pos[0], pos[2] - a.p.pos[2]) < d0) n++;
    }
    return n;
  }

  // Red after the plant: take a post that can see the bomb, ideally with a
  // wall or a crate beside it, and hold it, watching the bomb. Anchors and
  // lurkers watch from further back. When someone starts defusing, everyone
  // in earshot runs back to stop them.
  postPlant(b) {
    const g = this.game, p = this.p;
    const defuser = b.defuser != null ? g.getPlayer(b.defuser) : null;
    if (defuser?.alive && Math.hypot(b.pos[0] - p.pos[0], b.pos[2] - p.pos[2]) < 45) {
      return { goal: b.pos, urgent: true };
    }
    const key = 'post' + b.site + ':' + b.pos[0].toFixed(1);
    if (this.objSpotKey !== key || !this.objSpot) this.pickGuardSpot(b, key);
    return {
      goal: [this.objSpot[0], this.objSpot[2] ?? 0, this.objSpot[1]],
      look: [b.pos[0], b.pos[2]],
      duck: this.guardDuck,
      tether: { pos: b.pos, r: 18 },
    };
  }

  pickGuardSpot(b, key) {
    const g = this.game, nav = this.nav, world = g.world;
    const far = this.role === 'anchor' || this.role === 'lurk';
    const [r0, r1] = far ? [7, 15] : [3.5, 9];
    const bx = b.pos[0], by = b.pos[1] + 0.3, bz = b.pos[2];
    const taken = [];
    for (const a of this.team()) if (a !== this && a.objSpotKey === key && a.objSpot) taken.push(a.objSpot);
    let best = null, bestScore = -Infinity;
    for (let i = 0; i < 40; i++) {
      const a = Math.random() * Math.PI * 2, r = r0 + Math.random() * (r1 - r0);
      const x = bx + Math.cos(a) * r, z = bz + Math.sin(a) * r;
      const floors = nav.floorsAt(x, z);
      if (!floors.length) continue;
      // Any floor here: the ground, or a walkway or roof above it.
      const fy = floors[Math.floor(Math.random() * floors.length)];
      if (fy - b.pos[1] > 8 || b.pos[1] - fy > 3) continue;
      // Must see the bomb even crouched, so a defuser can't hide from us.
      if (!world.visible(x, fy + DUCK_EYE, z, bx, by, bz)) continue;
      // Something solid close by on a side or two: a spot to play off,
      // not the middle of open ground (and not a closed-in corner).
      let walls = 0;
      for (let k = 0; k < 8; k++) {
        const ka = (k * Math.PI) / 4;
        if (!world.visible(x, fy + 1.1, z, x + Math.cos(ka) * 1.6, fy + 1.1, z + Math.sin(ka) * 1.6)) walls++;
      }
      let score = Math.min(walls, 3) * 2 - Math.max(0, walls - 4) * 2 + Math.random() * 2;
      score += Math.max(0, Math.min(fy - b.pos[1], 6)) * 0.8; // looking down on the bomb
      for (const o of taken) if ((o[0] - x) * (o[0] - x) + (o[1] - z) * (o[1] - z) < 16) score -= 8;
      if (score > bestScore) { bestScore = score; best = [x, z, fy]; }
    }
    if (best) {
      this.objSpot = best; this.objSpotKey = key; this.objSpotUntil = Infinity; this.path = null;
    } else {
      const r = far ? 12 : 7;
      this.pickSpot(key, { min: [bx - r, bz - r], max: [bx + r, bz + r] });
    }
    this.guardDuck = Math.random() < this.style.crouch;
  }

  // A random reachable spot in a rect (shrunk by `inset` of its size), kept
  // until `key` changes or `keep` seconds pass.
  pickSpot(key, rect, inset = 0, keep = Infinity) {
    const t = this.game.time;
    if (this.objSpotKey === key && this.objSpot && t < this.objSpotUntil) return;
    const nav = this.nav;
    const w = rect.max[0] - rect.min[0], h = rect.max[1] - rect.min[1];
    let spot = null;
    // Where a spot has floors stacked (a catwalk over the floor, a roof),
    // careful roles often take the high one for the angle.
    const highChance = { anchor: 0.6, lurk: 0.5, support: 0.4, flank: 0.3, rush: 0.15 }[this.role] ?? 0.3;
    for (let i = 0; i < 20 && !spot; i++) {
      const x = rect.min[0] + w * (inset + Math.random() * (1 - 2 * inset));
      const z = rect.min[1] + h * (inset + Math.random() * (1 - 2 * inset));
      const floors = nav.floorsAt(x, z);
      if (!floors.length) continue;
      const y = floors.length > 1 && key !== 'plant' && key !== 'rescue' && Math.random() < highChance ? floors[floors.length - 1] : floors[0];
      spot = [x, z, y];
    }
    this.objSpot = spot ?? [(rect.min[0] + rect.max[0]) / 2, (rect.min[1] + rect.max[1]) / 2, 0];
    this.objSpotKey = key;
    this.objSpotUntil = t + keep;
    this.path = null;
  }

  // Alt is edge-triggered, so alternate pressed/released ticks.
  pressAlt() {
    this.altToggle = !this.altToggle;
    return this.altToggle;
  }

  turnTowards(wantYaw, wantPitch, dt, speedMul = 1) {
    const maxTurn = this.skill.turn * DEG * dt * speedMul;
    const dy = wrapAngle(wantYaw - this.yaw);
    const dp = wantPitch - this.pitch;
    // Fast when far off, slowing down near the target.
    const k = Math.min(1, dt * 14);
    this.yaw = wrapAngle(this.yaw + Math.max(-maxTurn, Math.min(maxTurn, dy * k + Math.sign(dy) * Math.min(Math.abs(dy), maxTurn * 0.15))));
    this.pitch += Math.max(-maxTurn, Math.min(maxTurn, dp * k + Math.sign(dp) * Math.min(Math.abs(dp), maxTurn * 0.15)));
  }

  scan(eye) {
    const g = this.game, p = this.p, t = g.time;
    const team = this.team();
    let best = null, bestScore = Infinity;
    let noise = null, noiseD = Infinity;
    let seen = 0;
    const fx = -Math.sin(this.yaw), fz = -Math.cos(this.yaw);
    const px = p.pos[0], pz = p.pos[2];
    const ex = eye[0], ey = eye[1], ez = eye[2];
    const hasSmokes = g.smokes.length > 0;
    const teamMode = g.mode === 'teams';
    for (let i = 0; i < g.players.length; i++) {
      const o = g.players[i];
      if (!o.alive || !isEnemy(p, o) || g.frozen(o)) continue;
      const dx = o.pos[0] - px, dz = o.pos[2] - pz;
      const d2 = dx * dx + dz * dz;
      if (d2 > 8100) continue;
      const d = Math.sqrt(d2);
      const inFov = (dx * fx + dz * fz) / (d || 1) > COS_FOV || d < 5;
      const recentlyHurtBy = p.lastAttacker === o.id && t - p.lastHurtTime < 1.5;
      const aw = o.weapons?.[o.active];
      const quiet = aw?.silenced || WEAPONS[aw?.id]?.silenced;
      const heard = t - o.lastFire < 0.3 && d < (quiet ? 8 : 30);
      if (!inFov && !recentlyHurtBy && !heard) continue;
      // Visible if head or chest is in line of sight.
      const oEye = o.ducked ? DUCK_EYE : STAND_EYE;
      const ox = o.pos[0], oy = o.pos[1], oz = o.pos[2];
      const vis = (g.world.visible(ex, ey, ez, ox, oy + oEye, oz) ||
        g.world.visible(ex, ey, ez, ox, oy + oEye * 0.7, oz)) &&
        !(hasSmokes && g.smokeBlocks(ex, ey, ez, ox, oy + oEye * 0.8, oz));
      if (vis && (inFov || recentlyHurtBy)) {
        seen++;
        // Score in metres: the nearest enemy wins unless someone else is
        // shooting us, we're already on someone, or our team already has
        // that one covered.
        let score = d;
        if (recentlyHurtBy) score -= 15;
        if (this.target === o.id && this.targetVisible) score -= 6;
        // Is it looking at us? Then it's the bigger threat.
        const ofx = -Math.sin(o.yaw), ofz = -Math.cos(o.yaw);
        if (-(dx * ofx + dz * ofz) / (d || 1) > 0.9) score -= 4;
        let on = 0;
        for (let j = 0; j < team.length; j++) {
          const b = team[j];
          if (b !== this && b.target === o.id && b.targetVisible) on++;
        }
        score += on * (teamMode ? 9 : 5);
        // A per-bot, per-enemy preference that doesn't flicker.
        score += ((Math.sin(this.bias + o.id * 12.9898) * 43758.5453) % 1 + 1) % 1 * 6;
        if (score < bestScore) { bestScore = score; best = o; }
      } else if ((heard || recentlyHurtBy) && !this.targetVisible && d < noiseD) {
        noise = o; noiseD = d;
      }
    }
    // A shot we heard: not every bot comes running. Close noise and being
    // shot always count; otherwise it depends on the role and on how many of
    // our team are already heading over there.
    if (noise && !best && t >= this.ignoreNoiseUntil) {
      const hurt = p.lastAttacker === noise.id && t - p.lastHurtTime < 1.5;
      let crowd = 0;
      for (let j = 0; j < team.length; j++) {
        const b = team[j];
        if (b === this) continue;
        const s = b.investigating && b.lastSeenPos;
        if (s) {
          const ndx = s[0] - noise.pos[0], ndz = s[2] - noise.pos[2];
          if (ndx * ndx + ndz * ndz < 100) crowd++;
        }
      }
      const go = hurt || noiseD < 8 || (crowd < 2 && Math.random() < this.style.curiosity);
      if (go) {
        // Come at it from our own angle, not the exact spot.
        const off = noiseD > 10 ? 2 + Math.random() * 4 : 0;
        const a = Math.random() * Math.PI * 2;
        this.lastSeenPos = [noise.pos[0] + Math.cos(a) * off, noise.pos[1], noise.pos[2] + Math.sin(a) * off];
        this.lastSeenTime = t - 1.5;
        this.investigating = true;
      } else {
        // Decided to stay put: don't reconsider every scan.
        this.ignoreNoiseUntil = t + 2 + Math.random() * 2;
      }
    }
    this.enemiesSeen = seen;
    if (best) {
      if (this.target !== best.id || !this.targetVisible) {
        this.reactionUntil = t + this.skill.reaction * (0.75 + Math.random() * 0.5);
        const e = this.skill.aimError;
        this.aimErr = [(Math.random() * 2 - 1) * e, (Math.random() * 2 - 1) * e * 0.6];
        this.aimHead = Math.random() < this.skill.head;
        this.crouchFire = Math.random() < this.style.crouch;
      }
      this.target = best.id;
      this.targetVisible = true;
      // Defending a bomb site: call out where Red is.
      if (g.objective === 'bomb' && p.team === 'blue' && g.bomb.state !== 'planted' && g.round.state === 'live') {
        for (const [k, r] of Object.entries(g.map.sites)) {
          if (best.pos[0] > r.min[0] - 8 && best.pos[0] < r.max[0] + 8 && best.pos[2] > r.min[1] - 8 && best.pos[2] < r.max[1] + 8) {
            const plan = this.plan();
            if (plan.called !== k || t - plan.calledAt > 5) { plan.called = k; plan.calledAt = t; }
          }
        }
      }
      this.lastSeenPos = [...best.pos];
      this.lastSeenTime = t;
      this.investigating = false;
      this.path = null;
    } else {
      this.targetVisible = false;
    }
    const prev = this.dropGoal;
    this.dropGoal = this.pickDrop()?.id ?? null;
    if (this.dropGoal !== prev) this.path = null;
  }

  // Where an ally is heading, as [x, z].
  static heading(b) {
    if (b.roamGoal) return [b.roamGoal[0], b.roamGoal[2]];
    if (b.objSpot) return [b.objSpot[0], b.objSpot[1]];
    if (b.viaFor) return b.viaFor;
    return [b.p.pos[0], b.p.pos[2]];
  }

  // Somewhere to wander to when there's nothing else to do: a few random
  // spots, scored by the role. Everyone prefers spots their team isn't
  // already heading for.
  pickRoamGoal() {
    const nav = this.nav, p = this.p, g = this.game;
    const heads = [];
    for (const b of this.team()) if (b !== this) heads.push(BotBrain.heading(b));
    // The team plan pulls the choice somewhere: a rally point to move as a
    // loose group, the enemy's side of the map, or close to where we are.
    const plan = this.plan();
    let pull = null, pullW = 0;
    if (plan.name === 'group') {
      if (!plan.rally || g.time > plan.rallyUntil) {
        plan.rally = nav.randomOpenPoint(Math.random);
        plan.rallyUntil = g.time + 15 + Math.random() * 15;
      }
      pull = plan.rally; pullW = 1.2;
    } else if (plan.name === 'push' && g.mode === 'teams') {
      const es = g.map.teamSpawns?.[p.team === 'red' ? 'blue' : 'red'];
      if (es?.length) { const s = es[Math.floor(Math.random() * es.length)].pos; pull = [s[0], s[2]]; pullW = 0.8; }
    } else if (plan.name === 'hold') {
      pull = [p.pos[0], p.pos[2]]; pullW = 1;
    }
    let best = null, bestScore = -Infinity;
    // Careful roles like a high spot (a roof, a walkway, a tower): a better
    // angle on more of the map, and on more than one enemy at a time.
    const highW = { anchor: 1.6, lurk: 1.3, support: 1, flank: 0.6, rush: 0.2 }[this.role] ?? 0.5;
    for (let i = 0; i < 14; i++) {
      const [x, z, y] = nav.randomOpenPoint(Math.random);
      const self = Math.hypot(x - p.pos[0], z - p.pos[2]);
      let apart = 40;
      for (const h of heads) apart = Math.min(apart, Math.hypot(x - h[0], z - h[1]));
      let score = Math.min(apart, 25) * (this.role === 'lurk' ? 2 : 1);
      if (apart < 5) score -= 20; // never the same spot as a teammate
      if (this.role === 'rush') score += Math.min(self, 40) * 0.6;
      else if (this.role === 'anchor') score -= Math.max(0, self - 20) * 0.8;
      if (pull) score -= Math.max(0, Math.hypot(x - pull[0], z - pull[1]) - 8) * pullW;
      score += Math.min(y, 7) * highW;
      score += Math.random() * 6;
      if (score > bestScore) { bestScore = score; best = [x, y, z]; }
    }
    return best ?? [...p.pos];
  }

  // A path to goal ([x, y, z]); flankers and lurkers go round by a detour
  // point, kept for as long as the goal stays roughly the same.
  // detour: true lets the role decide, false never, +1 / -1 always, on that
  // side of the straight line.
  routeTo(goal, detour, walkOnly = false) {
    const nav = this.nav, p = this.p;
    const gx = goal[0], gz = goal[2] ?? goal[1];
    const gy = goal.length >= 3 ? goal[1] : undefined;
    const from = { ay: p.pos[1], walkOnly };
    if (!this.viaFor || Math.hypot(this.viaFor[0] - gx, this.viaFor[1] - gz) > 6) {
      this.viaFor = [gx, gz];
      this.via = detour ? this.pickVia(gx, gz, detour === true ? 0 : detour) : null;
    }
    if (Array.isArray(this.via)) {
      const a = nav.findPath(p.pos[0], p.pos[2], this.via[0], this.via[1], this.pathNoise(), { ...from, by: this.via[2] });
      const b = a && nav.findPath(this.via[0], this.via[1], gx, gz, this.pathNoise(), { ay: this.via[2], by: gy, walkOnly });
      if (a && b) return a.concat(b);
      this.via = null;
    }
    return nav.findPath(p.pos[0], p.pos[2], gx, gz, this.pathNoise(), { ...from, by: gy });
  }

  pathNoise() {
    return { seed: this.pathSeed, amt: 0.5 };
  }

  // Turn the running direction towards dir at our own turn rate, so bots
  // run in curves rather than snapping between headings.
  steer(dir, dt) {
    if (!this.travelDir) { this.travelDir = dir; return dir; }
    const a = Math.atan2(this.travelDir[1], this.travelDir[0]);
    const diff = wrapAngle(Math.atan2(dir[1], dir[0]) - a);
    // A U-turn (or a blocked corner) isn't worth easing into.
    if (Math.abs(diff) > 2.4) { this.travelDir = dir; return dir; }
    const step = this.turnRate * dt;
    const na = a + Math.max(-step, Math.min(step, diff));
    this.travelDir = [Math.cos(na), Math.sin(na)];
    return this.travelDir;
  }

  // A point off to one side of the straight line to (gx, gz), not too far
  // out of the way, and away from the detours our team is already taking.
  pickVia(gx, gz, sideSign = 0) {
    if (!sideSign && Math.random() >= this.style.detour) return null;
    const nav = this.nav, p = this.p;
    const ax = p.pos[0], az = p.pos[2];
    const L = Math.hypot(gx - ax, gz - az);
    if (L < 14) return null;
    const others = [];
    for (const b of this.team()) if (b !== this && Array.isArray(b.via)) others.push(b.via);
    let best = null, bestScore = -Infinity;
    // A side we were told to take: if nothing fits, look again a little
    // further out of the way before giving up on it.
    for (let pass = 0; pass < (sideSign ? 2 : 1) && !best; pass++) {
    const maxDetour = pass ? 2.1 : 1.7, minSide = pass ? 0.12 : 0.2;
    for (let i = 0; i < 24; i++) {
      const [x, z, y] = nav.randomOpenPoint(Math.random);
      const [ci, cj] = nav.cellOf(x, z);
      if (!nav.isMain(ci, cj)) continue;
      const detour = (Math.hypot(x - ax, z - az) + Math.hypot(gx - x, gz - z)) / L;
      if (detour < 1.12 || detour > maxDetour) continue;
      const cross = ((gx - ax) * (z - az) - (gz - az) * (x - ax)) / L;
      if (sideSign && Math.sign(cross) !== sideSign) continue;
      const side = Math.abs(cross);
      if (side < L * minSide) continue;
      let apart = 20;
      for (const o of others) apart = Math.min(apart, Math.hypot(x - o[0], z - o[1]));
      const score = side + apart - detour * 8;
      if (score > bestScore) { bestScore = score; best = [x, z, y]; }
    }
    }
    return best;
  }

  // Steer dir ([x, z]) away from friendlies closer than radius (in FFA, from
  // anyone but our target).
  spreadOut(dir, radius, weight) {
    const g = this.game, p = this.p;
    let px = 0, pz = 0;
    const r2 = radius * radius;
    const myX = p.pos[0], myY = p.pos[1], myZ = p.pos[2];
    const teamMode = g.mode === 'teams';
    for (let i = 0; i < g.players.length; i++) {
      const o = g.players[i];
      if (o === p || !o.alive || o.id === this.target) continue;
      if (teamMode && isEnemy(p, o)) continue;
      const dx = myX - o.pos[0], dz = myZ - o.pos[2];
      const d2 = dx * dx + dz * dz;
      if (d2 >= r2 || Math.abs(o.pos[1] - myY) > 2) continue;
      const d = Math.sqrt(d2);
      const k = (1 - d / radius) / (d || 0.01);
      px += dx * k; pz += dz * k;
    }
    if (!px && !pz) return dir;
    const x = dir[0] + px * weight, z = dir[1] + pz * weight;
    const n = Math.hypot(x, z);
    return n > 1e-3 ? [x / n, z / n] : dir;
  }

  // The gun on the ground most worth walking to: worth more than what we
  // carry in that slot, and not too far.
  pickDrop() {
    const g = this.game, p = this.p;
    let best = null, bestScore = 0;
    for (const d of g.drops) {
      const slot = WEAPONS[d.weapon.id].slot;
      const gain = weaponValue(d.weapon) - weaponValue(p.weapons[slot]);
      if (gain <= 0 || !g.allows(d.weapon.id) || (d.noPickup.pid === p.id && g.time < d.noPickup.until)) continue;
      const dist = Math.hypot(d.pos[0] - p.pos[0], d.pos[2] - p.pos[2]);
      if (dist > 20 || Math.abs(d.pos[1] - p.pos[1]) > 3) continue;
      const score = gain - dist * 60;
      if (score > bestScore) { bestScore = score; best = d; }
    }
    return best;
  }

  // A primary we can pay for out of budget, picked at random from
  // PRIMARY_WEIGHTS. rich (0..1) tilts the odds by price: at 0 cheap guns are
  // likelier, at 1 rifle-priced guns and up are much likelier (prices above
  // an AK's don't count extra, so rich bots still mostly buy AKs and M4s).
  pickPrimary(pool, budget, rich, rand) {
    let ok = pool.filter((id) => WEAPONS[id].price <= budget);
    if (!ok.length) return null;
    // Rich bots skip the cheap SMGs and the pump shotgun when they can.
    const floor = Math.max(0, (rich - 0.5) * 4000);
    const strong = ok.filter((id) => WEAPONS[id].price >= floor);
    if (strong.length) ok = strong;
    const k = rich * 4 - 1;
    const weight = (id) => (PRIMARY_WEIGHTS[id] ?? 1) * Math.pow(Math.min(WEAPONS[id].price, 2500) / 1000, k);
    let sum = 0;
    for (const id of ok) sum += weight(id);
    let r = rand() * sum;
    for (const id of ok) if ((r -= weight(id)) < 0) return id;
    return ok[ok.length - 1];
  }

  // Spend our own money, like a CS 1.6 bot: the more we have, the more we
  // buy. Everything is rolled at random, but money moves the odds:
  //   - armor: a poor bot might buy a vest; a rich one always buys Kevlar +
  //     helmet. The difficulty's old armor chance (easy 30%, normal 50%,
  //     hard always) is the floor.
  //   - gun: a poor bot buys a cheap SMG or shotgun (or nothing on an eco),
  //     a rich one a rifle, sniper or machine gun. A bot that survived the
  //     last round keeps its gun and only tops up its ammo.
  //   - a kit on Blue, a pistol upgrade, HE and smoke grenades: likelier
  //     the richer we are.
  buyLoadout(rand = Math.random) {
    const g = this.game, p = this.p;
    const team = g.buyTeam(p);
    // The free for all weapon filter narrows both (Pistol only: no primary).
    let pool = Object.keys(PRIMARY_WEIGHTS).filter((id) => WEAPONS[id] && teamCanBuy(id, team) && g.allows(id));
    // Filtered free for all spawns with a free starter primary: buy only a
    // better (pricier) gun of the class in its place.
    const starter = p.weapons.primary && p.weapons.primary.id === WEAPON_FILTERS[g.weaponRule()].start ? p.weapons.primary.id : null;
    if (starter) pool = pool.filter((id) => WEAPONS[id].price > WEAPONS[starter].price);
    const pistols = PISTOL_POOL.filter((id) => teamCanBuy(id, team) && g.allows(id));
    // 0 at $1000 or less, 1 at $5500 and up.
    const rich = Math.max(0, Math.min(1, (p.money - 1000) / 4500));
    const needArmor = p.armor < 100 || !p.helmet;
    let wantArmor = needArmor && rand() < Math.max(this.skill.armor, rich * 1.5);
    const wantHelmet = wantArmor && rand() < 0.3 + rich * 1.2;
    const armorItem = wantHelmet ? 'kevlarHelmet' : 'kevlar';
    const armorCost = !wantArmor ? 0
      : p.armor >= 100 ? (wantHelmet && !p.helmet ? 350 : 0)
      : wantHelmet ? GEAR.kevlarHelmet.price : GEAR.kevlar.price;
    // On a full buy, keep a grenade's worth back.
    const nadeMoney = rich > 0.4 ? WEAPONS.hegrenade.price : 0;
    let boughtGun = false;
    if (!p.weapons.primary || (starter && pool.length)) {
      let pick = this.pickPrimary(pool, p.money - armorCost - nadeMoney, rich, rand) ??
        this.pickPrimary(pool, p.money - armorCost, rich, rand);
      // Can't have both a gun and armor: sometimes take the gun instead.
      if (!pick && wantArmor && rand() < 0.5) {
        pick = this.pickPrimary(pool, p.money, rich, rand);
        if (pick) wantArmor = false;
      }
      if (pick) boughtGun = g.buy(p, pick, true);
      else if (starter) g.buyAmmo(p, 'primary', true);
    } else g.buyAmmo(p, 'primary', true); // kept gun: top up its ammo
    if (wantArmor && !g.buy(p, armorItem, true) && p.armor < 100) g.buy(p, 'kevlar', true);
    if (g.objective === 'bomb' && p.team === 'blue' && rand() < 0.5 + rich) g.buy(p, 'defuser', true);
    // A better pistol: on an eco (no primary) it's the gun we fight with.
    const pistol = pistols[Math.floor(rand() * pistols.length)];
    const hasPrimary = !!p.weapons.primary;
    const pistolChance = hasPrimary ? (boughtGun ? 0.1 + rich * 0.4 : 0) : 0.6;
    const spare = hasPrimary ? 600 : 0;
    if (pistol && p.weapons.secondary?.id !== pistol && p.money >= WEAPONS[pistol].price + spare && rand() < pistolChance) {
      g.buy(p, pistol, true);
      if (hasPrimary) g.switchTo(p, 'primary', true);
    }
    // Grenades with what's left: an HE, then a smoke, more often when rich.
    if (rand() < 0.3 + rich * 0.8) g.buy(p, 'hegrenade', true);
    if (rand() < 0.15 + rich * 0.9) g.buy(p, 'smokegrenade', true);
  }
}
