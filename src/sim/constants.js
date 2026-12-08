// Shared simulation constants.
// The sim works in meters. Counter-Strike 1.6 values are written in CS "units"
// and converted with U so they can be compared with the original numbers.
// A CS player is 72 units tall; our stickman is 1.8 m, so 1 unit = 2.5 cm.

export const U = 0.025;

// Fixed simulation rate. Rendering runs at the display rate (60/120/144 Hz)
// and interpolates between ticks, so the sim stays deterministic and easy to
// run on a server later.
export const TICK_RATE = 120;
export const TICK_DT = 1 / TICK_RATE;

// Movement (CS 1.6 defaults: sv_gravity 800, sv_accelerate 5, sv_airaccelerate 10,
// sv_friction 4, sv_stopspeed 75..100, jump height 45 units).
export const GRAVITY = 800 * U;
export const JUMP_SPEED = Math.sqrt(2 * 800 * 45) * U;
export const ACCELERATE = 5;
export const AIR_ACCELERATE = 10;
export const AIR_WISH_CAP = 30 * U;
export const FRICTION = 4;
export const STOP_SPEED = 100 * U;
// CS 1.6 crouch-walks at a third of run speed; ours is faster (Kenny found
// a third too slow). Still under FOOTSTEP_MIN_SPEED, so crouching stays silent.
export const DUCK_SPEED_MUL = 0.55;
export const WALK_SPEED_MUL = 0.52;
export const STEP_HEIGHT = 18 * U;
export const DUCK_TIME = 0.2;
// Landing slows you down, unless you're holding jump to bunny hop.
export const LAND_SPEED_MUL = 0.8;
// Bunny hopping tops out at this multiple of the weapon's run speed (CS 1.6's
// BUNNYJUMP_MAX_SPEED_FACTOR).
export const BHOP_MAX_SPEED_MUL = 1.7;
// Recoil is CS 1.6's KickBack, scaled down so sprays are easier to hold.
export const RECOIL_SCALE = 0.75;
// Footstep cadence at full running speed (seconds per step). CS 1.6 plays a
// step every 300 ms when running and 400 ms when slower; we sit in between,
// which reads closer to how CS sounds in game. The walk cycle and the gun bob
// use the same cadence so legs, camera and sound stay in sync.
export const FOOTSTEP_TIME = 0.38;
// Below this speed (CS units/s) steps are silent, which is why shift-walking
// (250 * 0.52 = 130) and crouching make no noise.
export const FOOTSTEP_MIN_SPEED = 150;
export const JUMP_STAMINA_TIME = 0.5;

// Hull
export const PLAYER_RADIUS = 16 * U;
export const STAND_HEIGHT = 72 * U;
export const DUCK_HEIGHT = 46 * U;
export const STAND_EYE = 1.6;
export const DUCK_EYE = 1.0;

// Combat
export const MAX_HEALTH = 100;
export const MAX_ARMOR = 100;
export const RESPAWN_TIME = 3;
export const START_MONEY = 800;
export const MAX_MONEY = 16000;
// Flat kill reward regardless of weapon used (Gun Game pays $0).
export const KILL_REWARD = 300;
// Round-end payouts (CS 1.6 economy), indexed by objective mode and reason.
export const ROUND_WIN_REWARD = {
  bomb: { bomb: 3500, defused: 3600, eliminated: 3250, time: 3250 },
  hostage: { rescued: 2500, eliminated: 3000, time: 3250 },
};
// Losing a round pays LOSS_BASE on the first loss and increases by LOSS_STEP
// per consecutive loss up to LOSS_MAX (or LOSS_MAX_AFTER_STREAK if the team
// won at least two rounds in a row right before losing).
export const LOSS_BASE = 1400;
export const LOSS_STEP = 500;
export const LOSS_MAX = 3400;
export const LOSS_MAX_AFTER_STREAK = 3000;
// Kills this close together (seconds) chain into a double kill, triple
// kill and so on, announced by voice.
export const MULTI_KILL_WINDOW = 4;

// Hit group damage multipliers from CS 1.6.
export const HITGROUP_MUL = {
  head: 4,
  chest: 1,
  stomach: 1.25,
  arm: 1,
  leg: 0.75,
};

// Armor: CS 1.6 CBasePlayer::TakeDamage. The weapon's armorRatio scales how
// much damage gets through kevlar.
export const ARMOR_RATIO = 0.5;
export const ARMOR_BONUS = 0.5;

// Being shot slows you down briefly ("tagging").
export const TAG_SPEED_MUL = 0.55;
export const TAG_RECOVER_TIME = 0.6;

// Match rules. Free for all: first player to FFA_KILL_LIMIT kills wins.
// Teams: first team to TEAM_KILL_LIMIT kills wins. After a win the scoreboard
// stays up for MATCH_OVER_TIME, then a new match starts. Every match start, and
// every join, freezes you for START_DELAY (you can look around and buy, but
// not move, shoot or be hurt) so the game doesn't begin the instant you click.
export const FFA_KILL_LIMIT = 25;
export const TEAM_KILL_LIMIT = 50;
export const MATCH_OVER_TIME = 8;
export const START_DELAY = 3;

// Dropped guns lie on the ground this long before they disappear. In
// objective rounds they stay until the round ends instead.
export const DROP_LIFETIME = 10;
// How close you have to be to pick a gun up (meters, from your feet).
export const PICKUP_RANGE = 1.6;
// Walking over a gun picks it up when that slot is empty, like CS.
export const TOUCH_RANGE = 0.8;

// Objective rounds (Teams on a bomb or hostage map), CS 1.6 style: one life
// per round, a short freeze to buy at the start, first team to
// ROUND_WIN_LIMIT rounds wins the match. Red attacks (plants the bomb, guards
// the hostages), Blue defends (defuses, rescues).
export const ROUND_WIN_LIMIT = 7;
export const WIN_LIMIT_RANGE = { ffa: [5, 200], dm: [5, 200], rounds: [1, 30] };

export function winRuleKind(mode, map) {
  if (mode === 'gungame') return 'gungame';
  if (mode === 'teams') return map?.type === 'bomb' || map?.type === 'hostage' ? 'rounds' : 'dm';
  return 'ffa';
}

export function defaultWinLimit(mode, map) {
  const k = winRuleKind(mode, map);
  if (k === 'rounds') return ROUND_WIN_LIMIT;
  if (k === 'dm') return TEAM_KILL_LIMIT;
  if (k === 'ffa') return FFA_KILL_LIMIT;
  return null;
}

export function cleanWinLimit(n, mode, map) {
  const k = winRuleKind(mode, map);
  if (k === 'gungame') return null;
  const def = defaultWinLimit(mode, map);
  const v = Math.round(Number(n));
  if (!Number.isFinite(v) || v <= 0) return def;
  const [lo, hi] = WIN_LIMIT_RANGE[k];
  return Math.max(lo, Math.min(hi, v));
}
export const ROUND_FREEZE = 4;
export const ROUND_END_TIME = 5;
export const ROUND_TIME = { bomb: 115, hostage: 150 };
// Joining this long into a live round still spawns you; later you wait.
export const LATE_JOIN = 20;
// Buying closes BUY_TIME seconds after the round starts, counting the freeze
// countdown (CS 1.6 mp_buytime). Outside objective rounds it closes BUY_TIME
// seconds after you spawn, start countdown included.
export const BUY_TIME = 15;
// Respawn time used for "not until the next round" (JSON can't carry Infinity).
export const NEVER = 1e9;
// The bomb (CS 1.6: mp_c4timer 35, 3 s to plant, 10 s to defuse, 5 with a kit).
export const BOMB_TIMER = 35;
export const PLANT_TIME = 3;
export const DEFUSE_TIME = 10;
export const DEFUSE_KIT_TIME = 5;
export const DEFUSE_RANGE = 1.5; // meters from the bomb
export const BOMB_RADIUS = 20; // meters; damage falls off to 0 here
export const BOMB_DAMAGE = 500;
export const BOMB_PLANT_REWARD = 800;
// Hostages.
export const HOSTAGE_USE_RANGE = 1.9;
export const HOSTAGE_FOLLOW_DIST = 1.7;
export const HOSTAGE_SPEED = 230; // CS units/s
export const HOSTAGE_RESCUE_REWARD = 850;
export const HOSTAGE_HEALTH = 100;
// Killing hostages: the 1st in a round costs $1000, the 2nd $2000, the 3rd $3000...
export const HOSTAGE_KILL_PENALTY = 1000;
// Wading through water slows you down.
export const WATER_SPEED_MUL = 0.78;
// Swimming (deep water, see movement.js). You swim once the water is above
// your waist; the surface holds you with your eyes just above it. Jump swims
// up, crouch dives, and looking well up or down swims that way. Swimming
// forward into a bank climbs out of the water (a "water jump").
export const SWIM_DEPTH = 1.0; // water this far above your feet: swimming
export const SWIM_SPEED_MUL = 0.9; // x run speed (x WATER_SPEED_MUL on top)
export const SWIM_FRICTION = 2.5;
export const SWIM_ACCELERATE = 6;
export const FLOAT_EYE = 0.12; // eyes this far above the surface when floating
export const BUOYANCY = 9; // m/s^2 pulling you up to the surface
export const SWIM_PITCH_DEADZONE = 22; // degrees of look up/down that still swims level
export const WATER_JUMP_TIME = 0.6;
// Grenades (CS 1.6 wpn_hegrenade / ggrenade.cpp): 1.5 s fuse unless the
// grenade sets its own (the HE's is longer, see weapons.js), 100 damage
// falling off to 0 at the radius in weapons.js, low gravity, bounces off walls. Hold fire
// to pull the pin, let go to throw; Mouse 2 lobs it underhand.
export const NADE_FUSE = 1.5;
export const NADE_GRAVITY = 0.5;
export const NADE_PIN_TIME = 0.35; // pulling the pin before it can leave your hand
export const NADE_SWITCH_TIME = 0.5; // after a throw, the hand comes back with your gun
export const NADE_BOUNCE = 0.45; // restitution off walls and floors
export const NADE_RADIUS = 0.06; // meters (for collision)
// Smoke grenade cloud: grows to full size over SMOKE_GROW seconds, thins out
// over the last SMOKE_FADE seconds of its life, SMOKE_HEIGHT meters tall.
// A smoke grenade still rolling when its fuse is up waits up to
// SMOKE_MAX_WAIT seconds more to stop.
export const SMOKE_GROW = 1.5;
export const SMOKE_FADE = 3;
export const SMOKE_HEIGHT = 3.6;
export const SMOKE_MAX_WAIT = 3;
// Other players' footsteps fade out completely at this distance (meters).
export const FOOTSTEP_RANGE = 32;

// Bot names: art supplies. Past the list they get numbered ("Inkblot 2").
export const BOT_NAMES = [
  'Inkblot', 'Doodle', 'Scribble', 'Smudge', 'Sketch', 'Graphite', 'Charcoal', 'Pencil', 'Eraser', 'Crayon', 'Marker', 'Quill',
  'Pastel', 'Chalk', 'Easel', 'Canvas', 'Palette', 'Stencil', 'Sharpie', 'Gouache', 'Sepia', 'Smear', 'Blotter', 'Nib',
  'Squiggle', 'Hatch', 'Stipple', 'Outline', 'Shade', 'Tracer', 'Highlighter', 'Brush',
];
