// Wire protocol shared by the Durable Object (worker/room.js) and the browser
// (src/net/online.js). JSON for now; a binary encoding can replace pack/unpack
// later without touching either side's game logic.
//
// client -> server
//   { t: 'hello', v, name, map, weapons }      v = PROTOCOL_VERSION; the room's mode comes from its name (see roomMode);
//                                               map and weapons (free for all weapon filter) are used if the room is
//                                               empty, otherwise you join the room's map and filter
//   { t: 'cmds', seq, vt, cmds: [cmd, ...] }   seq = seq of the LAST cmd in the batch,
//                                               vt = server time the client is viewing others at
//                                               (each cmd also carries its own vt, which lag
//                                               compensation uses for the shots in that cmd)
//   { t: 'ping', c }
//   { t: 'admin', key, line, login }           admin console command; key = the ADMIN_KEY secret
//   { t: 'name', name }                        update the player's display name live in the room
//   { t: 'chat', text }                        in-game chat message (sanitized & broadcast by server)
//   binary Uint8Array [0x56, flags, ...mulaw]  push-to-talk voice frame (relayed with sender id)
// server -> client
//   { t: 'welcome', id, mode, map, weapons, time, tickRate, snapEvery }
//   { t: 'snap', time, ack, ackTime, me, players: [...], events: [...], match, drops: [...], nades: [...], obj }
//     obj = Game.objectiveInfo(): rounds, the bomb and the hostages (null outside objective rounds)
//     match = Game.matchInfo(): state 'live' | 'over', endsAt, winner, winnerTeam, teamKills
//     drops = guns on the ground: { id, w, pos, yaw, exp }
//     nades = grenades in flight: { id, w, pos, vel, rest }
//     smokes = smoke clouds: { id, pos, start, end, radius }
//   { t: 'pong', c, time }
//   { t: 'full' }  room is full
//   { t: 'admin', ok, lines: [string], auth }  admin console reply
//   { t: 'chat', id, name, team, text }        player chat message broadcast to the room
//   binary Uint8Array [0x56, flags, pidLo, pidHi, ...mulaw]  relayed voice frame
//   { t: 'map', map }  an admin changed the map (the match restarts on it)
//   (an outdated client is closed with code 4002 and a "refresh" reason)

export const GAME_VERSION = '2.15';
export const PROTOCOL_VERSION = 30; // 30: exact CS 1.6 recoil & spray patterns (29: push-to-talk voice chat (K)) (28: live online name sync) (27: in-game chat) (26: 120 Hz tick rate + customizable winLimit)
export const CHAT_MAX_LEN = 120;
export function cleanChat(text) {
  return String(text ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, CHAT_MAX_LEN);
}
export const SNAP_EVERY = 4; // ticks per snapshot: 120 Hz sim -> 30 Hz snapshots
export const SEND_EVERY = 2; // client sends a cmd batch every 2 ticks (60 Hz)
export const INTERP_DELAY = 0.1; // baseline: remote players are drawn 100 ms in the past
export const MAX_INTERP_DELAY = 0.25; // adaptive ceiling under heavy jitter / TCP stalls
export const MAX_LAG_COMP = 0.5; // the server rewinds at most 500 ms (CS 1.6 sv_maxunlag)
export const MAX_HUMANS = 10;
export const BOT_FILL = 0; // bots keep the room at this many players until humans fill it (0 = no bots)
export const DEFAULT_ROOM = 'public';
export const TEAMS_ROOM = 'public-teams';
export const GUNGAME_ROOM = 'public-gungame';

// Cloudflare Durable Object locationHint regions offered in the Server Browser.
export const REGIONS = [
  { id: 'enam', label: 'US East', short: 'US-E' },
  { id: 'wnam', label: 'US West', short: 'US-W' },
  { id: 'weur', label: 'Europe', short: 'EU' },
  { id: 'apac', label: 'Asia', short: 'ASIA' },
];
export const DEFAULT_REGION = 'enam';
export const REGION_MAP = Object.fromEntries(REGIONS.map((r) => [r.id, r]));

export function cleanRegion(id) {
  return typeof id === 'string' && Object.hasOwn(REGION_MAP, id) ? id : DEFAULT_REGION;
}

// A room plays Teams when its name ends in "teams", Gun Game when it ends in
// "gungame"; every other room is FFA.
export function roomMode(room) {
  if (/(^|-)teams$/.test(room)) return 'teams';
  if (/(^|-)gungame$/.test(room)) return 'gungame';
  return 'ffa';
}

// A room's Cloudflare locationHint region comes from its prefix (e.g.
// "wnam-public", "apac-a1b2c3d4-teams"); legacy unprefixed names live in US East.
export function roomRegion(room) {
  const m = typeof room === 'string' && room.match(/^(enam|wnam|weur|apac)-/);
  return m ? m[1] : DEFAULT_REGION;
}

// The quick play rooms PLAY ONLINE picks from, by mode (US East default).
export const PUBLIC_ROOMS = { ffa: DEFAULT_ROOM, teams: TEAMS_ROOM, gungame: GUNGAME_ROOM };

// Public room id for a given mode and region. US East keeps the original ids.
export function publicRoomId(mode, region = DEFAULT_REGION) {
  const base = PUBLIC_ROOMS[mode] ?? DEFAULT_ROOM;
  const reg = cleanRegion(region);
  return reg === DEFAULT_REGION ? base : `${reg}-${base}`;
}

export function makeCustomRoomId(region, mode, token) {
  const reg = cleanRegion(region);
  const suf = mode === 'teams' ? '-teams' : mode === 'gungame' ? '-gungame' : '';
  const cleanTok = String(token ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'room';
  return `${reg}-${cleanTok}${suf}`;
}

const MODE_NAMES = { ffa: 'Free for All', teams: 'Teams', gungame: 'Gun Game' };

// Official always-available public rooms across every region and mode.
export const OFFICIAL_ROOMS = REGIONS.flatMap((r) =>
  (['ffa', 'teams', 'gungame']).map((mode) => ({
    id: publicRoomId(mode, r.id),
    name: `${r.label} · ${MODE_NAMES[mode]}`,
    region: r.id,
    mode,
    official: true,
  })),
);

// PLAY ONLINE should put everyone together, so when the room for your mode is
// empty but another room in your region has people, join them instead of sitting alone.
// counts = { [room]: humans }, as GET /api/rooms returns it.
export function pickRoom(mode, counts = {}, region = DEFAULT_REGION) {
  const reg = cleanRegion(region);
  const candidates = ['ffa', 'teams', 'gungame'].map((m) => publicRoomId(m, reg));
  const mine = publicRoomId(mode, reg);
  if (counts[mine] > 0) return mine;
  let best = mine;
  for (const room of candidates) if ((counts[room] ?? 0) > (counts[best] ?? 0)) best = room;
  return best;
}

// Everything the owning client needs to predict and draw itself.
const OWN = [
  'team', 'alive', 'respawnAt', 'pos', 'vel', 'yaw', 'pitch', 'onGround', 'ducked', 'duckAmount',
  'stamina', 'jumpHeld', 'tagMul', 'health', 'armor', 'helmet', 'money', 'kills', 'deaths', 'headshots',
  'weapons', 'active', 'lastActive', 'nextAttack', 'deployEnd', 'reloading', 'reloadEnd',
  'shotsFired', 'pistolAcc', 'accuracy', 'lastFire', 'punch', 'zoom', 'spin', 'landSpeed',
  // The rest of the gun state, so the browser can replay the cmds the server
  // hasn't seen yet and keep predicting its own shots and recoil.
  'shotSeed', 'recoilDir', 'delayFire', 'decreaseShotsAt', 'fireHeld', 'altHeld', 'reloadHeld',
  'shellNext', 'resumeZoom', 'resumeZoomAt',
  'nextStab', 'frozenUntil', 'spawnedAt', 'life', 'task', 'defuser', 'useHeld',
  'nadePin', 'nadeRedrawAt', 'swimming', 'waterJump', 'wjDir', 'burstLeft', 'burstNext', 'burstSpread', 'silencing', 'silenceEnd', 'ggLevel',
];
// What other clients need to draw, interpolate and list someone.
const OTHER = [
  'id', 'name', 'team', 'isBot', 'alive', 'pos', 'vel', 'yaw', 'pitch', 'onGround', 'ducked', 'duckAmount',
  'health', 'kills', 'deaths', 'headshots', 'active', 'reloading', 'zoom', 'spin', 'task', 'swimming', 'ggLevel',
];

function pick(p, keys) {
  const o = {};
  for (const k of keys) o[k] = p[k];
  return o;
}

export function packOwn(p) { return pick(p, OWN); }

// Guns on the ground, as everyone sees them (ammo stays on the server).
export function packDrops(drops) {
  return drops.map((d) => ({ id: d.id, w: d.weapon.id, pos: d.pos, yaw: d.yaw, exp: d.expiresAt }));
}

// Grenades in flight. Clients carry them forward between snapshots.
export function packNades(nades) {
  return nades.map((n) => ({ id: n.id, w: n.weapon, pos: n.pos, vel: n.vel, rest: n.rest }));
}

// Smoke clouds (sent whole; there are only ever a few).
export function packSmokes(smokes) {
  return smokes.map((s) => ({ id: s.id, pos: s.pos, start: s.start, end: s.end, radius: s.radius }));
}

export function packOther(p) {
  const o = pick(p, OTHER);
  // Others only need the active gun's id (and whether its silencer is on) to draw it.
  const w = p.weapons[p.active];
  o.weapon = w ? w.id : null;
  o.silenced = !!w?.silenced;
  return o;
}

// Cmd fields the server accepts; anything else a client sends is dropped.
export function sanitizeCmd(c) {
  const num = (v, lo, hi) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : 0);
  const slot = ['primary', 'secondary', 'melee', 'grenade', 'smoke', 'nade', 'c4'].includes(c.slot) ? c.slot : null;
  let actions = null;
  if (Array.isArray(c.actions)) {
    actions = c.actions.slice(0, 4).map(cleanAction).filter(Boolean);
    if (!actions.length) actions = null;
  }
  return {
    fwd: Math.sign(num(c.fwd, -1, 1)), side: Math.sign(num(c.side, -1, 1)),
    jump: !!c.jump, duck: !!c.duck, walk: !!c.walk, fire: !!c.fire, alt: !!c.alt,
    reload: !!c.reload, slot, lastWeapon: !!c.lastWeapon, use: !!c.use,
    yaw: num(c.yaw, -1e6, 1e6), pitch: num(c.pitch, -Math.PI / 2, Math.PI / 2), actions,
    vt: Number.isFinite(c.vt) ? c.vt : null,
  };
}

function cleanAction(a) {
  if (!a) return null;
  if (a.type === 'buy' && typeof a.item === 'string') return { type: 'buy', item: a.item.slice(0, 24) };
  if (a.type === 'team' && (a.team === 'red' || a.team === 'blue')) return { type: 'team', team: a.team };
  if (a.type === 'drop') return { type: 'drop' };
  if (a.type === 'pickup' && Number.isInteger(a.id)) return { type: 'pickup', id: a.id };
  if (a.type === 'takeover' && Number.isInteger(a.id)) return { type: 'takeover', id: a.id };
  if (a.type === 'rebuy' && Array.isArray(a.items)) {
    return { type: 'rebuy', items: a.items.filter((i) => typeof i === 'string').slice(0, 8).map((i) => i.slice(0, 24)) };
  }
  return null;
}

// A map id from a client: only maps we have.
export function cleanMap(id, maps) {
  return typeof id === 'string' && Object.hasOwn(maps, id) ? id : null;
}

export function cleanName(name) {
  const s = String(name ?? '').replace(/[^\p{L}\p{N} _\-.]/gu, '').trim().slice(0, 16);
  return s || 'Player';
}

export function cleanServerName(name) {
  const s = String(name ?? '').replace(/[^\p{L}\p{N} _\-.,!+#&()'/]/gu, '').trim().slice(0, 28);
  return s || 'Custom Server';
}
