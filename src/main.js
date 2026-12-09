// Entry point: wires the sim (src/sim) to rendering, audio, input and UI.
//
// Practice runs the Game locally with bots. Online, the Game is a mirror of a
// server room (src/net/online.js) and only our own movement is simulated here.
//
// Loop: the sim ticks at a fixed 120 Hz (offline and online); rendering runs
// up to the configured Max FPS cap (60-240, bounded by display refresh) and
// interpolates player positions between ticks. Mouse look is applied every
// frame for the lowest possible input latency.
import * as THREE from 'three';
import { Game, emptyCmd, nextNadeSlot } from './sim/game.js';
import { BotBrain } from './sim/bot.js';
import { WEAPONS, NADE_SLOTS, WEAPON_FILTERS, cleanWeaponFilter } from './sim/weapons.js';
import { runAdmin, MAX_BOTS } from './sim/admin.js';
import {
  TICK_DT, STAND_EYE, DUCK_EYE, U, FOOTSTEP_TIME, FOOTSTEP_MIN_SPEED,
  FOOTSTEP_RANGE, GRAVITY, NADE_GRAVITY,
  BUY_TIME, SMOKE_HEIGHT,
  BOT_NAMES, WIN_LIMIT_RANGE, winRuleKind, cleanWinLimit,
} from './sim/constants.js';
import { canPlant, canDefuse, hostageInReach, siteAt, bombBeepInterval } from './sim/objective.js';
import { MAP_LIST, MAP_TYPE_LABEL, MAPS, getMap } from './maps/index.js';
import { GG_LADDER, GG_LAST, ggWeapon, ggRank } from './sim/gungame.js';
import { GameView } from './client/scene.js';
import { Audio, RELOAD_SOUNDS, SHELL_SOUNDS, RELOADED_SOUNDS, DEPLOY_SOUNDS, BUY_SOUNDS, STEP_SOUNDS, speak } from './client/audio.js';
import { VoiceChat } from './client/voice.js';
import { Input, keyName } from './client/input.js';
import { MenuMusic } from './client/music.js';
import { TouchControls, isTouchDevice } from './client/touch.js';
import { Spectator, SPEC_LABELS, worldBounds } from './client/spectator.js';
import { Hud, BuyMenu, SettingsPanel, loadSettings, saveSettings, renderGunIcons } from './client/hud.js';
import { OnlineSession, roomUrl, fetchServers, createServer, pingRegion } from './net/online.js';
import { GAME_VERSION, CHAT_MAX_LEN, cleanChat, cleanName, REGIONS, REGION_MAP, roomMode, roomRegion, cleanRegion } from './net/protocol.js';

const $ = (id) => document.getElementById(id);
const DEG = Math.PI / 180;
$('app-version').textContent = `v${GAME_VERSION}`;

const settings = loadSettings();
const canvas = $('game');
settings.weaponFilter = cleanWeaponFilter(settings.weaponFilter);
if (!MAPS[settings.map]) settings.map = MAP_LIST[0].id; // a removed map (Depot) falls back
const initialMenuMap = MAP_LIST[Math.floor(Math.random() * MAP_LIST.length)];
const game = new Game(initialMenuMap, { mode: settings.mode, weaponFilter: settings.weaponFilter });
const view = new GameView(canvas, game.map, game.world, settings);
const audio = new Audio();
audio.setVolume(settings.volume);
audio.setSfx(false); // main menu: music only, no background gunfire
const voiceHudEl = $('voice-hud');
const MIC_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a1 1 0 1 1 2 0 7 7 0 0 1-6 6.92V20h3a1 1 0 1 1 0 2H8a1 1 0 1 1 0-2h3v-2.08A7 7 0 0 1 5 11a1 1 0 1 1 2 0 5 5 0 0 0 10 0z"/></svg>';
let lastVoiceKey = '';
function renderVoiceHud() {
  const st = voice.hudState();
  const rows = [];
  if (st.self.state === 'talking') {
    const pct = Math.max(14, Math.min(100, Math.round(st.self.level * 100)));
    rows.push(`<div class="voice-pill self">${MIC_ICON}<span>TALKING</span><span class="v-bar"><i style="width:${pct}%"></i></span></div>`);
  } else if (st.self.state === 'requesting') {
    rows.push(`<div class="voice-pill self">${MIC_ICON}<span>ALLOW MIC…</span></div>`);
  } else if (st.self.state === 'denied') {
    rows.push(`<div class="voice-pill denied">${MIC_ICON}<span>MIC BLOCKED</span></div>`);
  }
  for (const sp of st.others) {
    const p = game.getPlayer(sp.pid);
    if (!p) continue;
    const teamCls = p.team === 'red' ? 'team-red' : p.team === 'blue' ? 'team-blue' : 'team-ffa';
    const pct = Math.max(14, Math.min(100, Math.round(sp.level * 100)));
    rows.push(`<div class="voice-pill">${MIC_ICON}<span class="v-name ${teamCls}">${escapeHtml(p.name)}</span><span class="v-bar"><i style="width:${pct}%"></i></span></div>`);
  }
  const html = rows.join('');
  if (html !== lastVoiceKey) {
    lastVoiceKey = html;
    voiceHudEl.innerHTML = html;
  }
}
const voice = new VoiceChat(audio, {
  onSend: (bytes) => net?.sendVoice(bytes),
  onState: () => renderVoiceHud(),
});
voice.setVolume(settings.voiceVolume);
const music = new MenuMusic(audio);
music.set({ level: settings.music });
const input = new Input(canvas, settings);
const hud = new Hud();
hud.chSettings = settings;
const { icons, glyphs } = renderGunIcons(view.renderer);
hud.glyphs = glyphs;
const buyMenu = new BuyMenu(icons, (item) => pendingActions.push({ type: 'buy', item }));
const settingsPanel = new SettingsPanel(settings, onSettingChange);
// Full 1.0x CS 1.6 visual camera climb with 40 ms smooth roll easing so shots
// climb to exact CS 1.6 viewpunch height without snapping in a single tick.
const CAM_PUNCH_SCALE = 1;
const CAM_PUNCH_EASE = 0.04;
let camPunchP = 0, camPunchY = 0;
// Explosion rumble offset (decays back to 0 independently of weapon recoil).
let shakeP = 0, shakeY = 0;
let curFov = settings.fov;
let chaseDist = 2.6;

// Phones and tablets: on-screen controls, no pointer lock.
const TOUCH = isTouchDevice();
document.body.classList.toggle('touch', TOUCH);
const touch = TOUCH ? new TouchControls(input, settings, {
  buy: () => setBuyMenu(!buyMenu.open),
  ammo: () => buyAmmo(),
  drop: () => dropOrPickup(),
  scores: (show) => { if (scoresForced === null) showScoreboard(show); },
  pause: () => pauseGame(),
  // While spectating, FIRE / SCOPE switch player and JUMP switches camera.
  spectate: (id) => spectateButton(id),
  knife: () => { input.pending.slot = me?.active === 'melee' ? (me.weapons.primary ? 'primary' : 'secondary') : 'melee'; },
  nade: () => {
    // Next grenade you carry; past the last one, back to your gun.
    if (!me) return;
    const next = nextNadeSlot(me);
    if (NADE_SLOTS.includes(me.active) && (!next || next === me.active || NADE_SLOTS.indexOf(next) < NADE_SLOTS.indexOf(me.active))) {
      input.pending.slot = me.weapons.primary ? 'primary' : 'secondary';
    } else if (next) input.pending.slot = 'nade';
  },
  cycle: () => {
    // primary -> pistol -> knife -> primary, skipping empty slots.
    const order = ['primary', 'secondary', 'melee'];
    const i = order.indexOf(me?.active);
    for (let k = 1; k <= 3; k++) {
      const next = order[(i + k) % 3];
      if (me?.weapons[next]) { input.pending.slot = next; break; }
    }
  },
}) : null;

let me = null;
let net = null; // OnlineSession while playing online
const brains = new Map();
let mode = 'menu'; // menu | playing | paused
let teamMsgUntil = 0; // "You joined ..." banner after switching team
let pendingActions = [];
let acc = 0;
let last = performance.now();
let lastRender = 0;
let nextRenderAt = 0;
let killInfo = null;
let menuAngle = 0;
let lastCount = null; // countdown number last shown, for its beep
let goUntil = 0; // "GO!" stays up briefly after the countdown
let scoresForced = null; // scoreboard title while it's held open to show the winner
let alertMsg = null; // { html, until }: "BOMB PLANTED" and the like
let nextBeep = 0; // when the planted bomb beeps next (game time)
// F1 re-buy: what you bought since your last spawn, and what you bought the
// life (or round) before that, which is what F1 buys again.
let buyLog = [];
let lastBuys = [];
const spec = new Spectator(); // who/how we watch while dead in a round
const specLook = { id: null, yaw: 0, pitch: 0 }; // their last view angles, for gun sway
const timers = [];
const underwaterEl = $('underwater');
const smokeEl = $('smoke-screen');
let smokeShown = 0;
const stepState = new Map();

// ---------- Setup ----------

const WIN_RULE_META = {
  ffa: { label: 'Kills to win', setting: 'winFfa' },
  dm: { label: 'Team kills to win', setting: 'winTeamKills' },
  rounds: { label: 'Rounds to win', setting: 'winRounds' },
};

function practiceWinLimit(m = settings.mode, map = getMap(settings.map)) {
  const meta = WIN_RULE_META[winRuleKind(m, map)];
  if (!meta) return null;
  return cleanWinLimit(settings[meta.setting], m, map);
}

function syncPracticeWinRow() {
  const map = getMap(settings.map);
  const kind = winRuleKind(settings.mode, map);
  const meta = WIN_RULE_META[kind];
  $('prac-win-wrap').classList.toggle('hidden', !meta);
  if (!meta) return;
  const [lo, hi] = WIN_LIMIT_RANGE[kind];
  const box = $('m-win');
  $('prac-win-lbl').textContent = meta.label;
  box.min = String(lo);
  box.max = String(hi);
  box.value = String(practiceWinLimit(settings.mode, map));
}

// Bot count: a number box, 0 to MAX_BOTS. Out of range or junk snaps back.
const botsBox = $('m-bots');
botsBox.max = String(MAX_BOTS);
botsBox.value = String(settings.bots);
$('m-diff').value = settings.difficulty;
botsBox.addEventListener('change', () => {
  const n = Math.max(0, Math.min(MAX_BOTS, Math.round(+botsBox.value) || 0));
  botsBox.value = String(n);
  if (n === settings.bots) return;
  settings.bots = n;
  saveSettings(settings);
  onSettingChange('bots');
});
botsBox.addEventListener('keydown', (e) => { if (e.key === 'Enter') botsBox.blur(); });
$('m-diff').addEventListener('change', () => { settings.difficulty = $('m-diff').value; onSettingChange('difficulty'); });

// Practice win target (kills or rounds; hidden for Gun Game).
const winBox = $('m-win');
winBox.addEventListener('change', () => {
  const map = getMap(settings.map);
  const meta = WIN_RULE_META[winRuleKind(settings.mode, map)];
  if (!meta) return;
  const v = cleanWinLimit(winBox.value, settings.mode, map);
  winBox.value = String(v);
  if (settings[meta.setting] === v) return;
  settings[meta.setting] = v;
  saveSettings(settings);
  renderMapPick();
  onSettingChange('winLimit');
});
winBox.addEventListener('keydown', (e) => { if (e.key === 'Enter') winBox.blur(); });

// Free for all weapon filter: All, Pistol only, ... Grenades only.
const weaponsBox = $('m-weapons');
weaponsBox.innerHTML = Object.entries(WEAPON_FILTERS).map(([id, f]) => `<option value="${id}">${f.label}</option>`).join('');
weaponsBox.value = settings.weaponFilter;
weaponsBox.addEventListener('change', () => {
  settings.weaponFilter = cleanWeaponFilter(weaponsBox.value);
  saveSettings(settings);
  renderMapPick();
  onSettingChange('weaponFilter');
});

// Practice bots. In FFA everyone (bots included) fights everyone. In Teams the
// bots are dealt Blue first so the player, who joins Red, evens the sides.
function setupBots(restart = true) {
  for (const [id, b] of brains) { b.dispose(); game.removePlayer(id); view.removeView(id); }
  brains.clear();
  view.clearCorpses();
  game.setMode(settings.mode);
  game.setWeaponFilter(settings.weaponFilter);
  game.setWinLimit(practiceWinLimit(settings.mode, game.map));
  for (let i = 0; i < settings.bots; i++) addBot(game.mode === 'teams' ? (i % 2 ? 'red' : 'blue') : 'ffa');
  if (restart) game.restartMatch();
}

// A bot with a name nobody has yet ("Inkblot", then "Inkblot 2" past 12).
function addBot(team = game.defaultTeam()) {
  const used = new Set(game.players.map((p) => p.name));
  const pool = [...BOT_NAMES].sort(() => Math.random() - 0.5);
  let name = pool.find((n) => !used.has(n));
  for (let i = 2; !name; i++) name = pool.map((n) => `${n} ${i}`).find((n) => !used.has(n));
  const p = game.addPlayer({ name, team, isBot: true });
  brains.set(p.id, new BotBrain(game, p, null, settings.difficulty));
  return p;
}

function removeBot() {
  const id = [...brains.keys()].pop();
  if (id == null) return;
  brains.get(id)?.dispose();
  brains.delete(id);
  game.removePlayer(id);
  view.removeView(id);
  stepState.delete(id);
}

function onSettingChange(k) {
  if (k === 'volume') audio.setVolume(settings.volume);
  if (k === 'voiceVolume') voice.setVolume(settings.voiceVolume);
  if (k === 'music') music.set({ level: settings.music });
  if (k === 'maxFps') nextRenderAt = 0;
  if (k === 'binds') renderControls();
  if (k === 'name') {
    const clean = cleanName(settings.name);
    if (me) me.name = clean;
    net?.setName(clean);
  }
  if (mode !== 'menu' && !net) {
    if (k === 'bots' || k === 'mode' || k === 'weaponFilter' || k === 'winLimit') setupBots();
    if (k === 'difficulty') for (const b of brains.values()) b.setDifficulty(settings.difficulty);
  }
}

// Switch the level (practice map pick, or joining an online room that plays
// another map).
function loadMap(id) {
  if (game.map.id === id) return;
  game.setMap(getMap(id));
  view.setMap(game.map, game.world);
  for (const p of game.players) view.removeView(p.id);
  stepState.clear();
}

// ---------- Screens ----------

// Map cards inside Practice + live 3D orbiting preview (shared by Main Menu,
// Practice, and Play Online -> Create Server).
const MAP_SWATCH = { yard: ['#d9d1c1', '#8d9aa8'], canal: ['#3f93c4', '#dcb88f'], dunes: ['#e2cc9a', '#c99d62'], harbor: ['#9aa4ad', '#3f93c4'], frost: ['#eef2f6', '#2f6b4a'], warehouse: ['#8c5642', '#354463'] };
const mapPick = document.querySelector('#practice .map-pick');
mapPick.innerHTML = MAP_LIST.map((m) => {
  const [a, b] = MAP_SWATCH[m.id] ?? ['#888', '#555'];
  const kind = m.type === 'bomb' ? 'BOMB' : m.type === 'hostage' ? 'HOSTAGE' : 'DM';
  return `<button class="map-btn" data-map="${m.id}" role="radio" type="button" style="--sw:${a};--sw2:${b}"><i></i>${m.name.toUpperCase()}<small>${kind}${m.size ? ' · ' + m.size.toUpperCase() : ''}</small></button>`;
}).join('');

const MENU_MAP_ROTATE_MS = 12000;
let menuRotateAt = performance.now() + MENU_MAP_ROTATE_MS;

function menuPreviewCanvas() {
  if (!$('practice').classList.contains('hidden')) return $('prac-preview');
  if (!$('servers').classList.contains('hidden') && srvTab === 'create') return $('cs-preview');
  return null;
}

function pickRandomMenuMap() {
  const pool = MAP_LIST.filter((m) => m.id !== game.map.id);
  const next = pool[Math.floor(Math.random() * pool.length)] ?? MAP_LIST[0];
  loadMap(next.id);
  menuAngle = Math.random() * Math.PI * 2;
}

function orbitMenuCamera(dt) {
  menuAngle += dt * 0.08;
  const b = game.map.bounds ?? { min: [-36, -36], max: [36, 36] };
  const cx = (b.min[0] + b.max[0]) * 0.5;
  const cz = (b.min[1] + b.max[1]) * 0.5;
  const span = Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1]);
  const rad = Math.min(46, Math.max(24, span * 0.34));
  const h = Math.min(22, Math.max(13, rad * 0.48));
  const cam = view.camera;
  cam.position.set(cx + Math.sin(menuAngle) * rad, h, cz + Math.cos(menuAngle) * rad);
  cam.rotation.set(-0.42, menuAngle, 0);
  view.setFov(settings.fov);
  view.setUnderwater(false);
  view.viewModel.rig.visible = false;
  audio.setListener(cam.position.x, cam.position.y, cam.position.z, menuAngle);
}

// Blit the already-rendered 3D orbiting WebGL canvas into the active preview
// box (Practice or Create Server) with aspect-preserving center crop.
function blitOrbitPreview(dst) {
  if (!dst || !canvas.width || !canvas.height) return;
  const ctx = dst.getContext('2d');
  if (!ctx) return;
  const dw = dst.width, dh = dst.height;
  const sw = canvas.width, sh = canvas.height;
  const dAspect = dw / dh, sAspect = sw / sh;
  let sx = 0, sy = 0, cw = sw, ch = sh;
  if (sAspect > dAspect) {
    cw = sh * dAspect;
    sx = (sw - cw) * 0.5;
  } else {
    ch = sw / dAspect;
    sy = (sh - ch) * 0.5;
  }
  ctx.drawImage(canvas, sx, sy, cw, ch, 0, 0, dw, dh);
}

function updatePreviewMeta(prefix, map) {
  const kind = map.type === 'bomb' ? 'BOMB' : map.type === 'hostage' ? 'HOSTAGE' : 'DM';
  $(`${prefix}-map-name`).textContent = map.name.toUpperCase();
  const badge = $(`${prefix}-map-badge`);
  badge.textContent = kind;
  badge.className = `prac-badge ${map.type}`;
  $(`${prefix}-map-size`).textContent = map.size ? map.size.toUpperCase() : '';
}

function renderMapPick() {
  for (const b of mapPick.querySelectorAll('.map-btn')) {
    const on = b.dataset.map === settings.map;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  }
  const m = getMap(settings.map);
  updatePreviewMeta('prac', m);
  syncPracticeWinRow();
  let note;
  const lim = practiceWinLimit(settings.mode, m);
  const only = settings.weaponFilter !== 'all' ? ` · ${WEAPON_FILTERS[settings.weaponFilter].label}` : '';
  if (settings.mode === 'gungame') note = `<b>${m.name}</b> · Gun Game: every kill gives you the next gun, ${GG_LADDER.length} levels. Win with a knife kill on the last level`;
  else if (m.type === 'dm') note = settings.mode === 'teams' ? `<b>${m.name}</b> · Teams: first team to ${lim} kills` : `<b>${m.name}</b> · Free for all: first to ${lim} kills${only}`;
  else if (settings.mode !== 'teams') note = `<b>${m.name}</b> · Free for all: first to ${lim} kills${only}. Pick Teams for ${MAP_TYPE_LABEL[m.type].toLowerCase()}.`;
  else if (m.type === 'bomb') note = `<b>${m.name}</b> · Rounds (first to ${lim}): Red plants the bomb at A or B, Blue defends`;
  else note = `<b>${m.name}</b> · Rounds (first to ${lim}): Blue rescues the hostages, Red guards them`;
  $('prac-map-note').innerHTML = note;
}
renderMapPick();
mapPick.addEventListener('click', (e) => {
  const b = e.target.closest('.map-btn');
  if (!b || b.dataset.map === settings.map) return;
  settings.map = b.dataset.map;
  saveSettings(settings);
  renderMapPick();
  if (mode === 'menu' && !net) loadMap(settings.map);
});

// Practice mode switch (FFA / Teams / Gun Game).
function renderModePick() {
  for (const b of document.querySelectorAll('#practice .mode-btn')) {
    const on = b.dataset.mode === settings.mode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  }
  // The weapon filter is a free for all option.
  $('weapons-row').classList.toggle('hidden', settings.mode !== 'ffa');
}
renderModePick();
for (const b of document.querySelectorAll('#practice .mode-btn')) {
  b.addEventListener('click', () => {
    if (settings.mode === b.dataset.mode) return;
    settings.mode = b.dataset.mode;
    saveSettings(settings);
    renderModePick();
    renderMapPick();
    renderControls();
    onSettingChange('mode');
  });
}

function openPractice() {
  botsBox.value = String(settings.bots);
  $('m-diff').value = settings.difficulty;
  weaponsBox.value = settings.weaponFilter;
  renderModePick();
  renderMapPick();
  loadMap(settings.map);
  $('practice').classList.remove('hidden');
}

function closePractice() {
  $('practice').classList.add('hidden');
  menuRotateAt = performance.now() + MENU_MAP_ROTATE_MS;
}

// The in-game hint follows the key binds. (The full list is in Settings > Controls.)
function renderControls() {
  const b = settings.binds;
  const teamHint = settings.mode === 'teams' ? ` &nbsp;·&nbsp; ${keyName(b.switchTeam)} — switch team` : '';
  const weapons = `${keyName(b.primary)}/${keyName(b.secondary)}/${keyName(b.melee)}/${keyName(b.grenade)}/${keyName(b.bomb)}/${keyName(b.lastWeapon)} — weapons`;
  const comm = `Enter — chat &nbsp;·&nbsp; ${keyName(b.voice)} — voice`;
  $('hint').innerHTML = settings.mode === 'gungame'
    ? `Gun Game: each kill gives you the next gun · knife kills steal a level &nbsp;·&nbsp; ${weapons} &nbsp;·&nbsp; ${comm}`
    : `${keyName(b.buy)} — buy menu &nbsp;·&nbsp; ${weapons} &nbsp;·&nbsp; ${keyName(b.drop)} — drop / pick up${teamHint} &nbsp;·&nbsp; ${comm}`;
}
renderControls();

// Browsers only allow sound after a click or key press, so the menu music
// starts on the first one.
function startAudio() {
  audio.unlock();
  music.start();
}
for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, startAudio, { once: true });

function showPlaying() {
  $('menu').classList.add('hidden');
  $('practice').classList.add('hidden');
  $('servers').classList.add('hidden');
  $('pause').classList.add('hidden');
  $('settings').classList.add('hidden');
  hud.show(true);
  if (TOUCH) touch.show(true);
  else input.lock();
  input.inMatch = true;
  pausedAt = 0;
  mode = 'playing';
  audio.setSfx(true);
  music.set({ active: false });
}

function startPlaying() {
  startAudio();
  if (net) return showPlaying();
  if (!me) {
    loadMap(settings.map);
    setupBots(false);
    // A fresh match with a short countdown, so it doesn't start the instant
    // you click.
    me = game.addPlayer({ name: settings.name });
    game.restartMatch();
  }
  showPlaying();
}

function clearPlayers() {
  for (const b of brains.values()) b.dispose();
  for (const p of [...game.players]) { game.removePlayer(p.id); view.removeView(p.id); }
  brains.clear();
  view.clearCorpses();
  stepState.clear();
  game.drops = [];
  me = null;
}

function showMenu(status = '') {
  mode = 'menu';
  setConsole(false);
  setChat(false);
  clearChat();
  voice.setTalking(false);
  voice.clearSpeakers();
  input.inMatch = false;
  touch?.show(false);
  audio.setSfx(false);
  music.set({ active: true });
  if (buyMenu.open) setBuyMenu(false);
  input.unlock();
  $('pause').classList.add('hidden');
  $('servers').classList.add('hidden');
  $('practice').classList.add('hidden');
  $('menu').classList.remove('hidden');
  hud.show(false);
  hud.showScores(false);
  $('play-online').disabled = false;
  $('net-status').textContent = status;
  $('net-status').classList.toggle('hidden', !status);
  menuRotateAt = performance.now() + MENU_MAP_ROTATE_MS;
}

// Connect to a specific online room id (used by PLAY ONLINE, Server Browser,
// Create Server, and ?room= invite links).
function connectRoom(room, { map = settings.map, weaponFilter = settings.weaponFilter, winLimit = null } = {}) {
  startAudio();
  $('servers').classList.add('hidden');
  $('practice').classList.add('hidden');
  $('play-online').disabled = true;
  $('net-status').textContent = 'Connecting…';
  $('net-status').classList.remove('hidden');
  const rm = roomMode(room);
  if (rm !== settings.mode) {
    settings.mode = rm;
    saveSettings(settings);
    renderModePick();
    renderMapPick();
    renderControls();
  }
  clearPlayers();
  clearChat();
  voice.setTalking(false);
  voice.clearSpeakers();
  acc = 0;
  net = new OnlineSession(game, {
    url: roomUrl(room),
    name: settings.name,
    map,
    weaponFilter,
    winLimit,
    onMap: (id) => loadMap(getMap(id).id),
    onWelcome: (p) => {
      me = p;
      if (net) {
        net.room ??= room;
        net.region ??= roomRegion(room);
      }
      input.setAngles(me.yaw, 0);
      showPlaying();
    },
    onClose: (reason) => leaveOnline(reason),
    onRemove: (id) => { view.removeView(id); stepState.delete(id); },
    onAdmin: (msg) => onAdminReply(msg),
    onChat: (msg) => addChatMessage(msg),
    onVoice: (buf) => voice.receive(buf),
  });
}

function leaveOnline(status = '') {
  voice.setTalking(false);
  voice.clearSpeakers();
  net?.close();
  net = null;
  clearPlayers();
  killInfo = null;
  timers.length = 0;
  hud.ping(null);
  hud.room(null);
  // Clear ?room=... from the address bar so refreshing doesn't auto-rejoin.
  if (location.search.includes('room=')) {
    const u = new URL(location.href);
    u.searchParams.delete('room');
    history.replaceState(null, '', u.pathname + u.search + u.hash);
  }
  showMenu(status);
}

// ---------- Server Browser ----------

const MODE_LABELS = { ffa: 'FFA', teams: 'Teams', gungame: 'Gun Game' };
const ROOM_ID_RE = /^[a-z0-9-]{1,32}$/;
let srvTab = 'browse';
let srvFilterRegion = 'all';
let srvFilterMode = 'all';
let srvCreateRegion = cleanRegion(settings.region);
let srvListData = [];
let srvLoaded = false;
const regionPings = {}; // regionId -> ms | null
let srvPollTimer = null;
let csWinRule = null;
const csWinValues = { ffa: settings.winFfa, dm: settings.winTeamKills, rounds: settings.winRounds };

function pingClass(ms) {
  if (ms == null) return 'muted';
  return ms < 70 ? 'good' : ms < 140 ? 'ok' : 'bad';
}
function pingText(ms) {
  return ms == null ? '…' : `${ms} ms`;
}

function syncCreateWinRow() {
  const m = $('cs-mode').value;
  const map = getMap($('cs-map').value);
  const kind = winRuleKind(m, map);
  const meta = WIN_RULE_META[kind];
  $('cs-win-wrap').classList.toggle('hidden', !meta);
  if (!meta) { csWinRule = null; return; }
  const [lo, hi] = WIN_LIMIT_RANGE[kind];
  const box = $('cs-win');
  $('cs-win-lbl').textContent = meta.label;
  box.min = String(lo);
  box.max = String(hi);
  if (csWinRule !== kind) {
    csWinRule = kind;
    box.value = String(cleanWinLimit(csWinValues[kind], m, map));
  } else {
    box.value = String(cleanWinLimit(box.value, m, map));
  }
}

function syncCreateMapPreview() {
  const m = getMap($('cs-map').value);
  updatePreviewMeta('cs', m);
  syncCreateWinRow();
  if (mode === 'menu' && !net && !$('servers').classList.contains('hidden') && srvTab === 'create') {
    loadMap(m.id);
  }
}

function setSrvTab(tab) {
  srvTab = tab;
  const browse = tab === 'browse';
  $('tab-browse').classList.toggle('on', browse);
  $('tab-browse').setAttribute('aria-selected', String(browse));
  $('tab-create').classList.toggle('on', !browse);
  $('tab-create').setAttribute('aria-selected', String(!browse));
  $('srv-browse').classList.toggle('hidden', !browse);
  $('srv-create').classList.toggle('hidden', browse);
  if (!browse) {
    if (!$('cs-name').value.trim()) $('cs-name').value = `${settings.name}'s Server`.slice(0, 28);
    renderCreateRegions();
    syncCreateMapPreview();
  } else {
    menuRotateAt = performance.now() + MENU_MAP_ROTATE_MS;
  }
}

function renderFilterRegions() {
  const wrap = $('srv-regions');
  const allBtn = `<button class="srv-reg-btn${srvFilterRegion === 'all' ? ' on' : ''}" data-region="all" role="radio" aria-checked="${srvFilterRegion === 'all'}" type="button">All Regions</button>`;
  const regBtns = REGIONS.map((r) => {
    const on = srvFilterRegion === r.id;
    const ms = regionPings[r.id];
    return `<button class="srv-reg-btn${on ? ' on' : ''}" data-region="${r.id}" role="radio" aria-checked="${on}" type="button">${r.label}<span class="ping ${pingClass(ms)}">${pingText(ms)}</span></button>`;
  }).join('');
  wrap.innerHTML = allBtn + regBtns;
}

function renderCreateRegions() {
  const wrap = $('cs-regions');
  wrap.innerHTML = REGIONS.map((r) => {
    const on = srvCreateRegion === r.id;
    const ms = regionPings[r.id];
    return `<button class="cs-reg-card${on ? ' on' : ''}" data-region="${r.id}" role="radio" aria-checked="${on}" type="button"><span>${r.label}</span><span class="ping ${pingClass(ms)}">${pingText(ms)}</span></button>`;
  }).join('');
}

function renderServerList() {
  const tbody = $('srv-list');
  const empty = $('srv-empty');
  if (!srvLoaded) {
    tbody.innerHTML = '';
    empty.textContent = 'Loading servers…';
    empty.classList.remove('hidden');
    return;
  }
  const rows = srvListData.filter((s) => {
    if (srvFilterRegion !== 'all' && s.region !== srvFilterRegion) return false;
    if (srvFilterMode !== 'all' && s.mode !== srvFilterMode) return false;
    return true;
  });
  // Most players first, then lowest ping.
  rows.sort((a, b) => {
    if (b.humans !== a.humans) return b.humans - a.humans;
    const pa = regionPings[a.region] ?? 9999;
    const pb = regionPings[b.region] ?? 9999;
    if (pa !== pb) return pa - pb;
    return a.id.localeCompare(b.id);
  });
  if (!rows.length) {
    tbody.innerHTML = '';
    const msg = srvListData.length
      ? 'No servers match these filters.'
      : 'No active servers right now. Servers shut down automatically when empty.';
    empty.innerHTML = `<div>${msg}</div><button class="btn online-sub" id="srv-empty-create" type="button">+ CREATE SERVER</button>`;
    empty.classList.remove('hidden');
    $('srv-empty-create')?.addEventListener('click', () => setSrvTab('create'));
    return;
  }
  empty.classList.add('hidden');
  tbody.innerHTML = rows.map((s) => {
    const reg = REGION_MAP[s.region]?.label ?? s.region;
    const mapObj = getMap(s.map);
    const mapName = mapObj?.name ?? s.map;
    const ms = regionPings[s.region];
    const full = s.humans >= (s.maxHumans ?? 10);
    const live = s.humans > 0;
    const wf = s.mode === 'ffa' && s.weapons && s.weapons !== 'all' && WEAPON_FILTERS[s.weapons]
      ? `<span class="srv-badge filter">${escapeHtml(WEAPON_FILTERS[s.weapons].label)}</span>`
      : '';
    const wkind = winRuleKind(s.mode, mapObj);
    const wbadge = WIN_RULE_META[wkind] && s.winLimit
      ? `<span class="srv-badge filter">${s.winLimit}${wkind === 'rounds' ? 'R' : 'K'}</span>`
      : '';
    const botsTag = s.bots > 0 ? ` <small>+${s.bots}b</small>` : '';
    return `<tr class="srv-row${live ? ' srv-live' : ''}" data-room="${escapeHtml(s.id)}">
      <td><div class="srv-name"><span>${escapeHtml(s.name)}</span>${wf}${wbadge}</div></td>
      <td>${MODE_LABELS[s.mode] ?? s.mode}</td>
      <td>${escapeHtml(mapName)}</td>
      <td>${escapeHtml(reg)}</td>
      <td class="num srv-players ${full ? 'full' : live ? 'live' : ''}">${s.humans}/${s.maxHumans ?? 10}${botsTag}</td>
      <td class="num ping ${pingClass(ms)}">${pingText(ms)}</td>
      <td class="num"><button class="srv-join-btn" data-room="${escapeHtml(s.id)}" type="button" ${full ? 'disabled' : ''}>${full ? 'FULL' : 'JOIN'}</button></td>
    </tr>`;
  }).join('');
}

async function refreshServerBrowser() {
  const res = await fetchServers();
  srvLoaded = true;
  if (res) {
    srvListData = res.servers;
    $('srv-status').classList.add('hidden');
  } else {
    $('srv-status').textContent = 'Could not reach the server list.';
    $('srv-status').classList.remove('hidden');
  }
  renderServerList();
}

function probeRegionPings() {
  for (const r of REGIONS) {
    pingRegion(r.id).then((ms) => {
      if (ms !== null) {
        regionPings[r.id] = ms;
        renderFilterRegions();
        renderCreateRegions();
        renderServerList();
      }
    });
  }
}

function openServerBrowser(tab = 'browse') {
  startAudio();
  $('servers').classList.remove('hidden');
  setSrvTab(tab);
  renderFilterRegions();
  renderCreateRegions();
  renderServerList();
  refreshServerBrowser();
  probeRegionPings();
  clearInterval(srvPollTimer);
  srvPollTimer = setInterval(() => {
    if (!$('servers').classList.contains('hidden') && srvTab === 'browse' && !document.hidden) refreshServerBrowser();
  }, 5000);
}

function closeServerBrowser() {
  $('servers').classList.add('hidden');
  clearInterval(srvPollTimer);
  srvPollTimer = null;
  menuRotateAt = performance.now() + MENU_MAP_ROTATE_MS;
}

// Parse a raw room code or a pasted invite URL (?room=...).
function parseRoomInput(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  let id = s;
  try {
    if (/^https?:\/\//i.test(s) || s.includes('?')) {
      const u = new URL(s, location.origin);
      const q = u.searchParams.get('room');
      if (q) id = q;
    }
  } catch { /* treat as raw code */ }
  id = id.trim().toLowerCase();
  return ROOM_ID_RE.test(id) ? id : null;
}

// Populate Create Server dropdowns.
$('cs-map').innerHTML = MAP_LIST.map((m) => {
  const kind = m.type === 'bomb' ? 'Bomb' : m.type === 'hostage' ? 'Hostage' : 'DM';
  return `<option value="${m.id}">${m.name} (${kind})</option>`;
}).join('');
$('cs-map').value = settings.map;
$('cs-map').addEventListener('change', syncCreateMapPreview);
updatePreviewMeta('cs', getMap($('cs-map').value));
$('cs-weapons').innerHTML = Object.entries(WEAPON_FILTERS).map(([id, f]) => `<option value="${id}">${f.label}</option>`).join('');
$('cs-weapons').value = settings.weaponFilter;
$('cs-mode').value = settings.mode;
function syncCreateWeaponsRow() {
  $('cs-weapons-wrap').classList.toggle('hidden', $('cs-mode').value !== 'ffa');
  syncCreateWinRow();
}
syncCreateWeaponsRow();
$('cs-mode').addEventListener('change', syncCreateWeaponsRow);
$('cs-win').addEventListener('change', () => {
  const m = $('cs-mode').value;
  const map = getMap($('cs-map').value);
  const kind = winRuleKind(m, map);
  if (!WIN_RULE_META[kind]) return;
  const v = cleanWinLimit($('cs-win').value, m, map);
  $('cs-win').value = String(v);
  csWinValues[kind] = v;
});

$('close-servers').addEventListener('click', closeServerBrowser);
$('tab-browse').addEventListener('click', () => setSrvTab('browse'));
$('tab-create').addEventListener('click', () => setSrvTab('create'));
$('srv-refresh').addEventListener('click', () => { refreshServerBrowser(); probeRegionPings(); });
$('srv-regions').addEventListener('click', (e) => {
  const b = e.target.closest('.srv-reg-btn');
  if (!b) return;
  srvFilterRegion = b.dataset.region;
  if (srvFilterRegion !== 'all') {
    settings.region = cleanRegion(srvFilterRegion);
    srvCreateRegion = settings.region;
    saveSettings(settings);
  }
  renderFilterRegions();
  renderServerList();
});
$('srv-modes').addEventListener('click', (e) => {
  const b = e.target.closest('.srv-pill');
  if (!b) return;
  srvFilterMode = b.dataset.mode;
  for (const x of $('srv-modes').querySelectorAll('.srv-pill')) x.classList.toggle('on', x === b);
  renderServerList();
});
$('srv-list').addEventListener('click', (e) => {
  const target = e.target.closest('[data-room]');
  if (!target) return;
  const room = target.dataset.room;
  const row = srvListData.find((s) => s.id === room);
  if (row && row.humans >= (row.maxHumans ?? 10)) return;
  closeServerBrowser();
  connectRoom(room);
});
$('srv-code-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const id = parseRoomInput($('srv-code').value);
  if (!id) {
    $('srv-status').textContent = 'Enter a valid room code or invite link.';
    $('srv-status').classList.remove('hidden');
    return;
  }
  $('srv-code').value = '';
  closeServerBrowser();
  connectRoom(id);
});
$('cs-regions').addEventListener('click', (e) => {
  const b = e.target.closest('.cs-reg-card');
  if (!b) return;
  srvCreateRegion = cleanRegion(b.dataset.region);
  settings.region = srvCreateRegion;
  saveSettings(settings);
  renderCreateRegions();
});
$('srv-create').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('cs-submit');
  const st = $('cs-status');
  btn.disabled = true;
  st.textContent = 'Creating server…';
  st.classList.remove('hidden');
  const modeVal = $('cs-mode').value;
  const mapVal = $('cs-map').value;
  const mapObj = getMap(mapVal);
  const winLimit = cleanWinLimit($('cs-win').value, modeVal, mapObj);
  const res = await createServer({
    name: $('cs-name').value.trim() || `${settings.name}'s Server`,
    region: srvCreateRegion,
    mode: modeVal,
    map: mapVal,
    weapons: $('cs-weapons').value,
    bots: Math.max(0, Math.min(16, Math.round(+$('cs-bots').value) || 0)),
    winLimit,
    unlisted: $('cs-unlisted').checked,
  });
  btn.disabled = false;
  if (res.error || !res.server?.id) {
    st.textContent = res.error || 'Could not create server.';
    return;
  }
  st.classList.add('hidden');
  closeServerBrowser();
  connectRoom(res.server.id, { map: res.server.map, weaponFilter: res.server.weapons, winLimit: res.server.winLimit });
});

$('play').addEventListener('click', openPractice);
$('close-practice').addEventListener('click', closePractice);
$('start-practice').addEventListener('click', startPlaying);
$('play-online').addEventListener('click', () => openServerBrowser('browse'));
$('resume').addEventListener('click', startPlaying);
$('copy-invite').addEventListener('click', async () => {
  if (!net?.room) return;
  const link = `${location.origin}${location.pathname}?room=${encodeURIComponent(net.room)}`;
  const btn = $('copy-invite');
  try {
    await navigator.clipboard.writeText(link);
    btn.textContent = 'INVITE LINK COPIED!';
  } catch {
    prompt('Copy invite link:', link);
    btn.textContent = 'COPY INVITE LINK';
  }
  setTimeout(() => { btn.textContent = 'COPY INVITE LINK'; }, 1800);
});
$('quit').addEventListener('click', () => {
  if (net) return leaveOnline();
  clearPlayers();
  killInfo = null;
  timers.length = 0;
  showMenu();
});
const openSettings = () => $('settings').classList.remove('hidden');
$('open-settings').addEventListener('click', openSettings);
$('pause-settings').addEventListener('click', openSettings);
$('close-settings').addEventListener('click', () => $('settings').classList.add('hidden'));
canvas.addEventListener('click', () => { if (!TOUCH && mode === 'playing' && !input.locked && !buyMenu.open && !chatOpen) input.lock(); });

// Esc closes the Server Browser, Practice menu or Settings when on the main menu.
addEventListener('keydown', (e) => {
  if (e.code !== 'Escape' || mode !== 'menu') return;
  if (!$('servers').classList.contains('hidden')) closeServerBrowser();
  else if (!$('practice').classList.contains('hidden')) closePractice();
  else if (!$('settings').classList.contains('hidden') && !settingsPanel.capturing) $('settings').classList.add('hidden');
});

// Pausing: Esc, losing pointer lock (alt-tab, the browser's own Esc) or the
// touch pause button. Esc again resumes.
let pausedAt = 0;
let resumeOnLock = false;
function pauseGame() {
  if (mode !== 'playing') return;
  mode = 'paused'; // first, so closing the menu doesn't re-lock
  pausedAt = performance.now();
  resumeOnLock = false;
  audio.setSfx(false); // paused means quiet, even online where the match goes on
  if (buyMenu.open) setBuyMenu(false);
  setConsole(false);
  setChat(false);
  voice.setTalking(false);
  touch?.reset();
  // We release the mouse ourselves, which also lets us take it back on the
  // next Esc without a click (browsers allow that after exitPointerLock).
  input.unlock();
  const pr = $('pause-room');
  const copyBtn = $('copy-invite');
  if (net?.room) {
    const regLabel = REGION_MAP[net.region]?.label ?? net.region ?? '';
    const title = net.roomName || net.room;
    pr.innerHTML = `<b>${escapeHtml(title)}</b>${escapeHtml(regLabel)} · Code: ${escapeHtml(net.room)}`;
    pr.classList.remove('hidden');
    copyBtn.classList.remove('hidden');
    copyBtn.textContent = 'COPY INVITE LINK';
  } else {
    pr.classList.add('hidden');
    copyBtn.classList.add('hidden');
  }
  $('pause').classList.remove('hidden');
}

function resumeByKey() {
  // Ignore the same Esc that paused us (the browser can deliver it twice).
  if (performance.now() - pausedAt < 250) return;
  if (!$('settings').classList.contains('hidden')) {
    if (!settingsPanel.capturing) $('settings').classList.add('hidden');
    return;
  }
  if (TOUCH || input.locked) return startPlaying();
  // Resume once the browser hands the mouse back. If it refuses (it does
  // after you pressed Esc yourself), RESUME needs a click.
  resumeOnLock = true;
  input.lock();
}

input.on('lock', (locked) => {
  if (!locked && mode === 'playing') pauseGame();
  else if (locked && mode === 'paused' && resumeOnLock) { resumeOnLock = false; startPlaying(); }
});

// Guard against accidentally closing the tab mid-match (e.g. Ctrl+W, which
// browsers reserve outside fullscreen and don't allow pages to intercept).
addEventListener('beforeunload', (e) => {
  if (mode === 'menu') return;
  e.preventDefault();
  e.returnValue = '';
});

// The buy menu keeps pointer lock and uses a virtual cursor. Releasing and
// re-locking would make Chrome/Edge show "press Esc to show your cursor"
// after every purchase.
const vcursor = $('vcursor');
let hoverEl = null;
input.on('cursor', (c) => {
  vcursor.classList.toggle('hidden', !c);
  if (!c) { hoverEl = null; return; }
  vcursor.style.transform = `translate(${c.x}px, ${c.y}px)`;
  const el = document.elementFromPoint(c.x, c.y);
  if (el && el !== hoverEl) {
    hoverEl = el;
    el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  }
});
input.on('cursorClick', (c) => {
  const el = document.elementFromPoint(c.x, c.y);
  if (el && el !== vcursor) el.click();
});

function buyTimeOver() {
  if (game.mode === 'gungame') {
    alertMsg = { html: '<span class="alert">NO BUYING IN GUN GAME</span>', until: performance.now() + 1500 };
    return;
  }
  alertMsg = { html: `<span class="alert">BUY TIME IS OVER (${BUY_TIME} SECONDS)</span>`, until: performance.now() + 1800 };
}

// N: ammo packs for the gun in your hands (CS 1.6 prices).
function buyAmmo() {
  if (!me?.alive) return;
  if (!game.canBuy(me)) return buyTimeOver();
  pendingActions.push({ type: 'buy', item: 'ammo' });
}

// F1: buy again what you bought last life / round (CS 1.6's rebuy). The
// game skips what you already have.
function rebuy() {
  if (!me?.alive) return;
  if (!game.canBuy(me)) return buyTimeOver();
  const items = lastBuys.length ? lastBuys : buyLog;
  if (!items.length) {
    alertMsg = { html: '<span class="alert">NOTHING TO RE-BUY YET</span>', until: performance.now() + 1500 };
    return;
  }
  pendingActions.push({ type: 'rebuy', items: items.slice(-8) });
}

function setBuyMenu(open) {
  if (!me || !me.alive) open = false;
  if (open && !game.canBuy(me)) { buyTimeOver(); open = false; }
  if (open) setChat(false);
  buyMenu.kitAllowed = game.objective === 'bomb' && me?.team === 'blue';
  buyMenu.team = me ? game.buyTeam(me) : null;
  buyMenu.allow = (id) => game.allows(id);
  buyMenu.show(open, me);
  input.menuKeys = open;
  // Without pointer lock the real mouse cursor already works on the menu.
  input.setCursor(open && input.locked);
  if (!open && mode === 'playing' && !TOUCH) input.lock();
}
buyMenu.onClose = () => setBuyMenu(false);

input.on('key', (code) => {
  if (code === 'Escape' && mode === 'paused') return resumeByKey();
  if (mode !== 'playing') return;
  if (code === 'Backquote' && !chatOpen) return setConsole(!consoleOpen);
  if (consoleOpen) { if (code === 'Escape') setConsole(false); return; }
  if (chatOpen) { if (code === 'Escape') setChat(false); return; }
  if ((code === 'Enter' || code === 'NumpadEnter') && !buyMenu.open) return setChat(true);
  const b = settings.binds;
  if (code === b.buy) setBuyMenu(!buyMenu.open);
  else if (code === b.buyAmmo) buyAmmo();
  else if (code === b.rebuy) rebuy();
  else if (code === 'Escape' && buyMenu.open) setBuyMenu(false);
  else if (code === 'Escape') pauseGame();
  else if (buyMenu.open && /^(Digit|Numpad)\d$/.test(code)) buyMenu.key(+code.slice(-1));
  else if (buyMenu.open && code === 'Backspace') buyMenu.key('back');
  else if (code === b.switchTeam) switchTeam();
  else if (code === b.drop && !buyMenu.open) dropOrPickup();
  else if (code === b.scores) showScoreboard(true);
  else if (code === b.voice) voice.setTalking(true);
  else if (code === b.jump && !buyMenu.open) spectateButton('jump');
  else if (code === b.use && !buyMenu.open) spectateButton('use');
});
input.on('mouse', (button) => {
  if (mode !== 'playing' || buyMenu.open || consoleOpen || chatOpen) return;
  if (button === 0) spectateButton('fire');
  else if (button === 2) spectateButton('alt');
});
input.on('keyup', (code) => {
  if (code === settings.binds.scores && scoresForced === null) showScoreboard(false);
  if (code === settings.binds.voice) voice.setTalking(false);
});
input.on('blur', () => voice.setTalking(false));

// The bomb carrier is marked only for Red, who can see it in CS too.
function showScoreboard(show, title = '') {
  scoresAge = 0;
  const bomb = game.objective === 'bomb' && me?.team === 'red' && game.bomb.state === 'carried' ? game.bomb.carrier : null;
  const goal = me && game.players.includes(me) ? goalText() : '';
  hud.showScores(show, game.players, me?.id, game.mode, game.objective ? game.rounds : game.teamKills, title, { goal, bomb });
}

// While Tab is held the board keeps up with kills, deaths and the bomb.
let scoresAge = 0;
function refreshScoreboard(dt) {
  if (scoresForced !== null || hud.scoreboard.classList.contains('hidden')) return;
  scoresAge += dt;
  if (scoresAge >= 0.25) showScoreboard(true);
}

// G: pick up the gun in reach (swapping with yours), or drop the one in hand.
function dropOrPickup() {
  if (!me?.alive) return;
  const d = game.pickupTarget(me, input.yaw);
  pendingActions.push(d ? { type: 'pickup', id: d.id } : { type: 'drop' });
}

// ---------- Announcer ----------

// A global voice line everyone hears, like CS 1.6's radio "Bomb has been
// planted". Uses the recorded clip (with reverb and echo) when there is
// one, otherwise the browser's speech voice.
function announce(clip, text) {
  if (!audio.sfxOn) return;
  try { announcer?.stop(); } catch { /* already ended */ }
  announcer = audio.play('announce_' + clip, { volume: 1, jitter: 0, voice: true });
  if (announcer) audio.duck(announcer.buffer.duration + 0.7);
  else speak(text, settings.volume ?? 1);
}

// ---------- Multi-kill announcer ----------

// Kenny's announcer pack: 2 kills = doublekill, 3 = triplekill, 4 = quadrakill,
// 5 or more = pentakill (public/audio/announcer/).
const MULTI_KILLS = [null, null, ['DOUBLE KILL', 'doublekill'], ['TRIPLE KILL', 'triplekill'], ['QUADRA KILL', 'quadrakill'], ['PENTA KILL', 'pentakill']];
let announcer = null;
function announceMultiKill(n) {
  const [text, clip] = MULTI_KILLS[Math.min(n, MULTI_KILLS.length - 1)];
  hud.multiKill(text, n);
  // A newer call cuts off the last one (a shotgun double then triple).
  try { announcer?.stop(); } catch { /* already ended */ }
  announcer = audio.play('announce_' + clip, { volume: 1, jitter: 0, voice: true });
  // Duck the gunfire under the voice line so it can be heard mid-fight.
  if (announcer) audio.duck(announcer.buffer.duration + 0.7); // + the echo tail
}

// ---------- Admin console (~) ----------
// Practice: commands run on the local game. Online: they go to the room,
// which runs them only with the right admin password (the ADMIN_KEY secret on
// the Worker). The password is remembered in this browser after a login.

const ADMIN_KEY_STORE = 'stickshooter.adminKey';
const consoleEl = $('console'), consoleLog = $('console-log'), consoleInput = $('console-input');
let consoleOpen = false;
let consoleHello = false;
let pendingAdminKey = null;
const consoleHistory = [];
let historyAt = 0;

function storedAdminKey() {
  try { return localStorage.getItem(ADMIN_KEY_STORE); } catch { return null; }
}
function storeAdminKey(k) {
  try { if (k) localStorage.setItem(ADMIN_KEY_STORE, k); else localStorage.removeItem(ADMIN_KEY_STORE); } catch { /* private mode */ }
}

function consolePrint(lines, cls = '') {
  for (const line of [].concat(lines)) {
    const d = document.createElement('div');
    if (cls) d.className = cls;
    d.textContent = line;
    consoleLog.append(d);
  }
  while (consoleLog.childElementCount > 200) consoleLog.firstChild.remove();
  consoleLog.scrollTop = consoleLog.scrollHeight;
}

function setConsole(open) {
  if (open && (mode !== 'playing' || TOUCH)) return;
  if (consoleOpen === open) return;
  if (open) {
    if (chatOpen) setChat(false);
    voice.setTalking(false);
  }
  consoleOpen = open;
  consoleEl.classList.toggle('hidden', !open);
  input.typing = open ? 'console' : (chatOpen ? 'chat' : false);
  input.keys.clear();
  input.mouse.left = input.mouse.right = false;
  if (open) {
    if (buyMenu.open) setBuyMenu(false);
    // Keep pointer lock (like the buy menu) so closing doesn't need a click.
    input.setCursor(input.locked);
    consoleInput.value = '';
    consoleInput.focus();
    if (!consoleHello) {
      consoleHello = true;
      consolePrint('Admin console. Type help for commands, ~ or Esc to close.', 'ok');
    }
    if (net && !storedAdminKey()) consolePrint('Online, admin commands need the password: login <password>');
  } else {
    consoleInput.blur();
    input.setCursor(false);
  }
}

// Practice: what the commands can do outside the Game itself.
const practiceHost = {
  maps: MAPS,
  botCount: () => brains.size,
  setBots(n) {
    n = Math.max(0, Math.min(MAX_BOTS, n));
    while (brains.size < n) addBot();
    while (brains.size > n) removeBot();
    settings.bots = n;
    botsBox.value = String(n);
    saveSettings(settings);
    return brains.size;
  },
  setDifficulty(d) {
    settings.difficulty = d;
    $('m-diff').value = d;
    saveSettings(settings);
    for (const b of brains.values()) b.setDifficulty(d);
  },
  changeMap(id) {
    settings.map = id;
    saveSettings(settings);
    loadMap(id);
    setupBots(); // restarts the match on the new map, with us in it
    renderMapPick();
  },
};

function runConsole(line) {
  line = line.trim();
  if (!line) return;
  consolePrint('> ' + line, 'in');
  consoleHistory.push(line);
  historyAt = consoleHistory.length;
  const [word, ...rest] = line.split(/\s+/);
  const cmd = word.toLowerCase();
  if (cmd === 'clear') { consoleLog.textContent = ''; return; }
  if (!net) {
    const res = runAdmin(game, practiceHost, me, line);
    if (res.lines.length) consolePrint(res.lines, res.ok ? '' : 'err');
    return;
  }
  if (cmd === 'login') {
    pendingAdminKey = rest.join(' ');
    if (!pendingAdminKey) return consolePrint('Usage: login <password>', 'err');
    net.send({ t: 'admin', key: pendingAdminKey, login: true });
    return;
  }
  if (cmd === 'logout') { storeAdminKey(null); return consolePrint('Logged out.'); }
  const key = storedAdminKey();
  if (!key) return consolePrint('Admin only. Type: login <password>', 'err');
  net.send({ t: 'admin', key, line });
}

function onAdminReply(msg) {
  if (msg.auth === true && pendingAdminKey) storeAdminKey(pendingAdminKey);
  if (msg.auth === false) storeAdminKey(null);
  pendingAdminKey = null;
  if (msg.lines?.length) consolePrint(msg.lines, msg.ok ? (msg.auth ? 'ok' : '') : 'err');
}

consoleInput.addEventListener('keydown', (e) => {
  if (e.code === 'Backquote') { e.preventDefault(); return; } // closes the console instead of typing `
  if (e.key === 'Enter') {
    const line = consoleInput.value;
    consoleInput.value = '';
    runConsole(line);
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault();
    historyAt = Math.max(0, Math.min(consoleHistory.length, historyAt + (e.key === 'ArrowUp' ? -1 : 1)));
    consoleInput.value = consoleHistory[historyAt] ?? '';
  }
});

// ---------- In-game chatbox (Enter) ----------

const chatEl = $('chat'), chatLog = $('chat-log'), chatRow = $('chat-row'), chatInput = $('chat-input');
chatInput.maxLength = CHAT_MAX_LEN;
let chatOpen = false;
const CHAT_FADE_MS = 10000;
const CHAT_MAX_MSGS = 40;

function clearChat() {
  chatLog.textContent = '';
}

function addChatMessage({ name, team, text }) {
  const clean = cleanChat(text);
  if (!clean) return;
  const row = document.createElement('div');
  row.className = 'chat-msg';
  const nm = document.createElement('span');
  const teamCls = team === 'red' ? 'team-red' : team === 'blue' ? 'team-blue' : 'team-ffa';
  nm.className = `chat-name ${teamCls}`;
  nm.textContent = `${name || 'Player'}:`;
  const body = document.createElement('span');
  body.className = 'chat-text';
  body.textContent = clean;
  row.append(nm, body);
  chatLog.append(row);
  while (chatLog.childElementCount > CHAT_MAX_MSGS) chatLog.firstChild.remove();
  chatLog.scrollTop = chatLog.scrollHeight;
  setTimeout(() => { row.classList.add('fade'); }, CHAT_FADE_MS);
}

function sendChatMessage(text) {
  const clean = cleanChat(text);
  if (!clean) return;
  if (net) net.sendChat(clean);
  else addChatMessage({ id: me?.id, name: me?.name ?? settings.name, team: me?.team ?? 'ffa', text: clean });
}

function setChat(open) {
  if (open && (mode !== 'playing' || consoleOpen || buyMenu.open)) return;
  if (chatOpen === open) return;
  if (open) voice.setTalking(false);
  chatOpen = open;
  chatEl.classList.toggle('open', open);
  chatRow.classList.toggle('hidden', !open);
  input.typing = open ? 'chat' : (consoleOpen ? 'console' : false);
  input.keys.clear();
  input.mouse.left = input.mouse.right = false;
  if (open) {
    chatInput.value = '';
    chatInput.focus();
    chatLog.scrollTop = chatLog.scrollHeight;
  } else {
    chatInput.blur();
  }
}

chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const text = chatInput.value;
    chatInput.value = '';
    setChat(false);
    sendChatMessage(text);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    setChat(false);
  }
});

// ---------- Events from the sim ----------

const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3();

function viewToWorld(out) {
  // Viewmodel space is camera space.
  return out.applyMatrix4(view.camera.matrixWorld);
}

// Whose eyes the camera is in: you while alive, or the player you're
// spectating in first person (CS 1.6 in-eye). Their gun, crosshair and
// animations show as if you were them.
function fpPlayer() {
  if (!me || mode === 'menu') return null;
  if (me.alive) return me;
  return spec.mode === 'eye' ? spectateTarget() : null;
}

function isFirstPerson(p) {
  return !!p && p === fpPlayer();
}

// Red <-> Blue. The sim takes us out and respawns us on the other side.
function switchTeam() {
  if (!me || game.mode !== 'teams') return;
  if (buyMenu.open) setBuyMenu(false);
  pendingActions.push({ type: 'team', team: me.team === 'red' ? 'blue' : 'red' });
}

function handleEvent(e) {
  const p = e.pid ? game.getPlayer(e.pid) : null;
  switch (e.type) {
    case 'shot': {
      const def = WEAPONS[e.weapon];
      // Kept well under the announcer (voice lines play at 1). Snipers and
      // the Deagle are louder, silenced guns (TMP, M4A1-S) much quieter and
      // only heard close by.
      const sil = !!(e.silenced || def.silenced);
      const sniper = def.accuracy.type === 'sniper' || def.accuracy.type === 'autosniper';
      const vol = sil ? 0.3 : sniper ? 0.55 : def.pellets || def.id === 'deagle' ? 0.5 : 0.42;
      const range = sil ? 20 : undefined;
      // The Glock has its own sound in burst mode; M4A1 has a muted sound when silenced.
      const snd = e.burst && def.id === 'glock18' ? 'shot_glock18_burst'
        : sil && def.id === 'm4a1' ? 'shot_m4a1_sil'
        : 'shot_' + def.id;
      let muzzle;
      if (isFirstPerson(p)) {
        view.viewModel.fire(def.pellets ? 1.6 : sniper || def.id === 'deagle' ? 1.4 : sil ? 0.72 : 1, { side: e.side ?? 0, flash: !sil });
        audio.play(snd, { volume: vol });
        view.camera.updateMatrixWorld();
        muzzle = viewToWorld(view.viewModel.muzzleView(_v));
        const ej = viewToWorld(view.viewModel.ejectView(_v2));
        if (!def.pellets || def.id === 'autoshotgun') {
          const q = view.camera.quaternion;
          const vel = _v3.set(1.6 + Math.random(), 1.4 + Math.random(), 0.4).applyQuaternion(q);
          vel.x += p.vel[0]; vel.z += p.vel[2];
          view.effects.shell(ej, vel);
        }
      } else {
        const v = view.views.get(p.id);
        if (!v) break;
        v.man.kick = 1;
        muzzle = v.man.muzzleWorld(_v);
        if (!sil) view.effects.muzzleFlash(muzzle, _v2.set(e.dir[0], e.dir[1], e.dir[2]));
        audio.play(snd, { pos: e.origin, volume: vol, range });
      }
      const tracerChance = sil ? 0 : def.pellets ? 0.35 : isFirstPerson(p) ? 0.5 : 0.8;
      for (const end of e.ends) {
        if (Math.random() < tracerChance) view.effects.tracer(muzzle, _v3.set(end[0], end[1], end[2]));
      }
      for (const im of e.impacts) view.effects.impact(im.pos, im.normal, im.material);
      bulletSounds(e);
      break;
    }
    case 'hit': {
      const victim = game.getPlayer(e.victim);
      const dir = e.from ? norm([e.pos[0] - e.from[0], e.pos[1] - e.from[1] - 1.5, e.pos[2] - e.from[2]]) : [0, 0, 0];
      view.effects.blood(e.pos, dir, e.group === 'head');
      if (me && e.attacker === me.id && e.victim !== me.id) {
        const killed = victim && victim.health <= 0;
        hud.hit(killed, e.group === 'head');
        audio.play(hitSound(e), { volume: e.group === 'head' ? 0.7 : 0.6 });
      }
      if (me && e.victim === me.id) {
        audio.play('hurt', { volume: 0.8 });
        if (e.from) {
          const ang = Math.atan2(-(e.from[0] - me.pos[0]), -(e.from[2] - me.pos[2])) - input.yaw;
          hud.hurt(-ang, e.damage);
        }
      } else if (victim) {
        audio.play(hitSound(e), { pos: e.pos, volume: 0.5 });
      }
      break;
    }
    case 'kill': {
      const attacker = e.attacker ? game.getPlayer(e.attacker) : null;
      const victim = game.getPlayer(e.victim);
      if (!victim) break;
      // Someone playing a bot shows (and scores) as that bot.
      const shownA = (e.as && game.getPlayer(e.as)) || attacker;
      const shownV = (e.victimAs && game.getPlayer(e.victimAs)) || victim;
      hud.kill({ attacker: shownA, victim: shownV, weapon: e.weapon, headshot: e.headshot, wallbang: e.wallbang, cause: e.cause, mine: me && (e.attacker === me.id || e.victim === me.id) });
      // The stickman falls down dead (CS 1.6 style) and the body stays a few
      // seconds; its gun is left on the ground.
      if (victim.pos[1] > -10) dropBody(victim, e);
      if (me && e.attacker === me.id && e.victim !== me.id) {
        audio.play('killConfirm', { volume: 0.5 });
        if (e.reward) hud.moneyPop(e.reward);
        if (e.multi >= 2) announceMultiKill(e.multi);
      }
      if (me && e.victim === me.id) {
        killInfo = { attacker: e.attacker, weapon: e.weapon, headshot: e.headshot, wallbang: e.wallbang, pos: [...me.pos], time: game.time };
        if (buyMenu.open) setBuyMenu(false);
      }
      break;
    }
    case 'reload': {
      if (isFirstPerson(p)) {
        const def = WEAPONS[e.weapon];
        view.viewModel.reload(e.duration, def.shellReload ?? null);
        if (!def.shellReload) {
          // Sounds follow the viewmodel animation: mag out, mag in, bolt/slide,
          // each gun with its own recorded parts.
          const parts = RELOAD_SOUNDS[def.id] ?? [[0.14, 'magOut', 0.6], [0.6, 'magIn', 0.65]];
          parts.forEach(([f, name, volume], i) => {
            const alt = i === 0 ? 'magOut' : /clipin|boxin/.test(name) ? 'magIn' : 'bolt';
            timers.push({ t: game.time + e.duration * f, fn: () => { if (p.reloading && isFirstPerson(p)) audio.play(name, { volume, alt }); } });
          });
        }
      } else if (p) {
        const first = RELOAD_SOUNDS[e.weapon]?.[0]?.[1] ?? 'magOut';
        audio.play(first, { pos: p.pos, volume: 0.45, alt: 'magOut' });
      }
      break;
    }
    case 'reloaded':
      if (isFirstPerson(p)) {
        const id = game.activeDef(p)?.id;
        if (RELOADED_SOUNDS[id]) audio.play(RELOADED_SOUNDS[id], { volume: 0.55, alt: 'bolt' });
      }
      break;
    case 'shell':
      if (isFirstPerson(p)) audio.play(SHELL_SOUNDS[game.activeDef(p)?.id] ?? 'shell', { volume: 0.55, alt: 'shell' });
      break;
    case 'deploy':
      if (isFirstPerson(p)) {
        view.viewModel.deploy();
        if (e.weapon === 'knife') audio.play('knifeDeploy', { volume: 0.35 });
        else audio.play(DEPLOY_SOUNDS[e.weapon] ?? 'deploy', { volume: 0.4, alt: 'deploy' });
      }
      break;
    case 'melee': {
      const sound = e.hit === 'flesh' ? 'knifeHit' : e.hit === 'wall' ? 'knifeWall' : null;
      // CS's stab sound is the blade going in, so it only plays when the stab
      // lands; a stab that misses gets its own swish.
      const swing = e.kind === 'stab' ? (e.hit === 'flesh' ? 'knifeStab' : 'knifeStabMiss') : 'knifeSlash';
      if (isFirstPerson(p)) {
        view.viewModel.melee(e.kind);
        audio.play(swing, { volume: 0.55 });
        if (sound) audio.play(sound, { volume: 0.7 });
      } else if (p) {
        const v = view.views.get(p.id);
        if (v) v.man.kick = 1;
        audio.play(swing, { pos: p.pos, volume: 0.5 });
        if (sound) audio.play(sound, { pos: e.pos ?? p.pos, volume: 0.6 });
      }
      if (e.hit === 'wall' && e.pos) view.effects.impact(e.pos, e.normal, e.material);
      break;
    }
    // ----- HE grenade -----
    case 'pin':
      if (isFirstPerson(p)) { view.viewModel.pinPull(); audio.play('pinpull', { volume: 0.7, alt: 'magOut' }); }
      else if (p) audio.play('pinpull', { pos: p.pos, volume: 0.5, alt: 'magOut', range: FOOTSTEP_RANGE });
      break;
    case 'throw':
      if (isFirstPerson(p)) { view.viewModel.throwNade(e.lob); audio.play('throw', { volume: 0.4 }); }
      else if (p) {
        const v = view.views.get(p.id);
        if (v) v.man.kick = 1;
        audio.play('throw', { pos: p.pos, volume: 0.4, range: FOOTSTEP_RANGE });
      }
      break;
    case 'nadeBounce':
      audio.play(e.weapon && e.weapon !== 'hegrenade' ? 'nadeBounceSoft' : 'heBounce', { pos: e.pos, volume: 0.6, jitter: 0.08 });
      break;
    case 'smokePop':
      audio.play('smokePop', { pos: e.pos, volume: 0.7, jitter: 0.04 });
      break;
    case 'burstMode':
      if (p === me) {
        audio.play('zoom', { volume: 0.4 });
        const off = WEAPONS[e.weapon]?.auto ? 'SWITCHED TO FULL AUTO' : 'SWITCHED TO SEMI-AUTOMATIC';
        alertMsg = { html: `<span class="alert">${e.on ? 'SWITCHED TO BURST-FIRE MODE' : off}</span>`, until: performance.now() + 1500 };
      }
      break;
    case 'silencerStart': {
      const dur = e.duration ?? 1.85;
      if (isFirstPerson(p)) {
        view.viewModel.toggleSilencer(e.on, dur);
        const beats = e.on
          ? [[0.32, 'silencerTurn', 0.45], [0.5, 'silencerTurn', 0.5], [0.68, 'silencerTurn', 0.55], [0.81, 'silencerLock', 0.6]]
          : [[0.22, 'silencerTurn', 0.48], [0.4, 'silencerTurn', 0.45], [0.58, 'silencerTurn', 0.42], [0.7, 'silencerUnlock', 0.55]];
        for (const [f, name, volume] of beats) {
          timers.push({ t: game.time + dur * f, fn: () => { if (p?.silencing && isFirstPerson(p)) audio.play(name, { volume }); } });
        }
      } else if (p) {
        audio.play('silencerTurn', { pos: p.pos, volume: 0.35, range: 14 });
      }
      break;
    }
    case 'silencer':
      if (isFirstPerson(p)) view.viewModel.setSilenced(e.on);
      if (p === me) {
        alertMsg = { html: `<span class="alert${e.on ? ' good' : ''}">${e.on ? 'SILENCER ATTACHED' : 'SILENCER DETACHED'}</span>`, until: performance.now() + 1400 };
      }
      break;
    case 'nadeExplode': {
      audio.play('heExplode', { pos: e.pos, volume: 1, jitter: 0.03, alt: 'explode' });
      view.effects.explosion(e.pos, e.water, WEAPONS.hegrenade.grenade.radius * U);
      if (me?.alive) {
        const d = Math.hypot(me.pos[0] - e.pos[0], me.pos[1] + 1 - e.pos[1], me.pos[2] - e.pos[2]);
        shakeP += Math.max(0, 0.12 - d * 0.005) * (Math.random() < 0.5 ? 1 : -1);
        shakeY += Math.max(0, 0.07 - d * 0.0035) * (Math.random() - 0.5);
      }
      break;
    }
    case 'pickup':
      if (p === me) audio.play('magIn', { volume: 0.6 });
      break;
    case 'drop':
      if (p === me && e.alive) audio.play('magOut', { volume: 0.5 });
      break;
    case 'ggLevel':
      // Gun Game: a kill moved someone up the ladder.
      if (p === me) {
        const lvl = e.level;
        const what = lvl >= GG_LAST ? 'KNIFE LEVEL' : WEAPONS[e.weapon]?.name.toUpperCase();
        alertMsg = { html: `<span class="gg-up">LEVEL ${lvl + 1}${e.stolen ? ' · STOLEN' : ''}</span><small>${what}</small>`, until: performance.now() + 1400 };
        audio.play('buy', { volume: 0.5 });
      } else if (me && e.victim === me.id && e.stolen) {
        alertMsg = { html: '<span class="alert">KNIFED · LEVEL LOST</span>', until: performance.now() + 1600 };
      }
      break;
    case 'matchEnd': {
      // Victory or defeat from the announcer pack (the blip if it hasn't loaded).
      const won = me && (e.team ? e.team === me.team : e.winner === me.id);
      if (!me) audio.play('win', { volume: 0.6 });
      else announce(won ? 'victory' : 'defeat', won ? 'Victory!' : 'Defeat.');
      break;
    }
    case 'dry':
      if (p === me) audio.play(game.activeDef(p)?.slot === 'secondary' ? 'dryPistol' : 'dryRifle', { volume: 0.7 });
      break;
    case 'zoom':
      if (p === me) audio.play('zoom', { volume: 0.6 });
      break;
    case 'buy':
      if (p === me) {
        const sounds = BUY_SOUNDS[e.item];
        if (sounds) sounds.forEach((s, i) => audio.play(s, { volume: i ? 0.25 : 0.5, alt: 'buy' }));
        else audio.play('buy', { volume: 0.4 });
        if (buyMenu.open) buyMenu.render(me);
        if (e.item !== 'ammo') buyLog.push(e.item);
      }
      break;
    case 'team':
      if (p === me) { killInfo = null; teamMsgUntil = performance.now() + 2500; }
      break;
    case 'spawn': {
      const v = view.views.get(p.id);
      if (v) v.man.revive();
      if (p === me) {
        input.setAngles(e.yaw ?? me.yaw, 0); killInfo = null;
        if (buyLog.length) { lastBuys = buyLog; buyLog = []; }
      }
      break;
    }
    case 'takeover': {
      // A dead player took over a teammate bot: they're alive in its body.
      const v = view.views.get(p?.id);
      if (v) v.man.revive();
      const bot = game.getPlayer(e.bot);
      if (p === me) {
        input.setAngles(e.yaw ?? me.yaw, e.pitch ?? 0);
        killInfo = null;
        spec.id = null;
        view.viewModel.deploy();
        audio.play('beep', { volume: 0.35 });
        alertMsg = { html: `<span class="alert good">YOU TOOK CONTROL OF ${escapeHtml(bot?.name ?? 'A BOT').toUpperCase()}</span>`, until: performance.now() + 2000 };
      }
      break;
    }
    // ----- Objective rounds -----
    case 'roundStart':
      alertMsg = null;
      if (buyMenu.open) buyMenu.render(me);
      break;
    case 'roundLive':
      audio.play('go', { volume: 0.45 });
      break;
    case 'roundEnd': {
      audio.play(me && e.winner === me.team ? 'win' : 'alert', { volume: 0.6 });
      const reward = me && e.rewards?.[me.id];
      if (reward) hud.moneyPop(reward);
      break;
    }
    case 'plantStart':
    case 'defuseStart': {
      // Keypad presses while arming; a pliers click to start defusing.
      if (!p) break;
      const pos = p === me ? null : p.pos;
      if (e.type === 'plantStart') {
        for (let i = 0; i < 5; i++) timers.push({ t: game.time + 0.15 + i * 0.5, fn: () => { if (p.task?.kind === 'plant' || p === me && me.task) audio.play('keypad' + (i % 3), { pos, volume: 0.5 }); } });
      } else {
        audio.play('bombDisarm', { pos, volume: 0.5, alt: 'magOut' });
      }
      break;
    }
    case 'planted':
      alertMsg = { html: `<span class="alert">BOMB PLANTED${e.site ? ` AT ${e.site}` : ''}</span>`, until: performance.now() + 2500 };
      audio.play('alert', { volume: 0.6 });
      if (game.bomb?.pos) audio.play('bombPlant', { pos: game.bomb.pos, volume: 0.6 });
      nextBeep = 0;
      announce('planted', 'The bomb has been planted.');
      break;
    case 'defused':
      alertMsg = { html: '<span class="alert good">BOMB DEFUSED</span>', until: performance.now() + 2500 };
      audio.play('defused', { pos: e.pos, volume: 0.9 });
      break;
    case 'explode':
      audio.play('explode', { volume: 1, jitter: 0 });
      view.effects.poof([e.pos[0], e.pos[1] + 1, e.pos[2]]);
      for (let i = 0; i < 8; i++) view.effects.poof([e.pos[0] + (Math.random() - 0.5) * 6, e.pos[1] + 0.5 + Math.random() * 3, e.pos[2] + (Math.random() - 0.5) * 6]);
      if (me?.alive) { const d = Math.hypot(me.pos[0] - e.pos[0], me.pos[2] - e.pos[2]); shakeP += Math.max(0, 0.12 - d * 0.003); }
      break;
    case 'bombDrop':
      if (me?.team === 'red') alertMsg = { html: '<span class="alert">THE BOMB WAS DROPPED</span>', until: performance.now() + 2000 };
      break;
    case 'bombPickup':
      if (p === me) { audio.play('magIn', { volume: 0.6 }); alertMsg = { html: '<span class="alert good">YOU PICKED UP THE BOMB</span>', until: performance.now() + 1800 }; }
      break;
    case 'hostageFollow':
    case 'hostageStop':
      if (p === me) audio.play(e.type === 'hostageFollow' ? 'buy' : 'dry', { volume: 0.5 });
      break;
    case 'hostageHit': {
      const dir = e.from ? norm([e.pos[0] - e.from[0], e.pos[1] - e.from[1] - 1.5, e.pos[2] - e.from[2]]) : [0, 0, 0];
      view.effects.blood(e.pos, dir, e.group === 'head');
      audio.play('hitBody', { pos: e.pos, volume: 0.5 });
      break;
    }
    case 'hostageKilled':
      if (me && e.pid === me.id) {
        alertMsg = { html: `<span class="alert">YOU KILLED A HOSTAGE · -$${e.fine}</span>`, until: performance.now() + 2500 };
        if (e.fine) hud.moneyPop(-e.fine);
      } else {
        alertMsg = { html: '<span class="alert">A HOSTAGE HAS BEEN KILLED</span>', until: performance.now() + 1800 };
      }
      break;
    case 'rescued':
      audio.play('rescue', { volume: 0.6 });
      alertMsg = { html: '<span class="alert good">HOSTAGE RESCUED</span>', until: performance.now() + 1500 };
      break;
  }
}


// Bullet hitting a player: helmet dink, kevlar thud, headshot or flesh.
function hitSound(e) {
  if (e.group === 'head') return e.armorHit ? 'hitHelmet' : 'hitHead';
  return e.armorHit ? 'hitKevlar' : 'hitBody';
}

// Where bullets land: a ricochet off concrete or metal, CS style. Throttled
// so a spray from one gun doesn't turn into noise.
let lastRic = 0;
function bulletSounds(e) {
  const now = performance.now();
  const im = e.impacts[e.impacts.length - 1];
  if (!im || now - lastRic < 45) return;
  lastRic = now;
  const metal = im.material === 'metal' || im.material === 'grate';
  audio.play(metal ? 'ricMetal' : 'ricConcrete', { pos: im.pos, volume: 0.4, jitter: 0.06 });
}

// What's underfoot: the material of the box we stand on, or the map's ground.
const _under = [];
function surfaceUnder(p) {
  if (game.inWater(p)) return 'water';
  _under.length = 0;
  const [x, y, z] = p.pos;
  game.world.overlapping(x - 0.05, y - 0.06, z - 0.05, x + 0.05, y + 0.01, z + 0.05, _under);
  const box = _under.find((b) => b.kind !== 'ground');
  return box?.material ?? game.map.ground ?? 'concrete';
}

function stepSound(p) {
  const s = surfaceUnder(p);
  return s === 'water' ? 'splash' : STEP_SOUNDS[s] ?? 'step';
}

function norm(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

// ---------- Per-frame view update ----------

function lerp(a, b, t) { return a + (b - a) * t; }
// Which scope overlay a zoomed player looks through: 'sniper' (AWP, Scout,
// autosnipers) or 'rifle' (AUG / SG 552 sight), or false when not zoomed.
function scopeKind(p, def) {
  if (!p || !(p.zoom > 0) || !def?.zoomLevels) return false;
  return def.scope ? 'sniper' : 'rifle';
}

// Swimming: a stroke every SWIM_STROKE_TIME while you swim, slower and
// softer while you tread water. Jumping or falling in makes a splash.
const SWIM_STROKE_TIME = 0.75;
function swimSounds(p, s, dt, moved) {
  const swimming = !!p.swimming && p.alive;
  if (swimming && !s.swim) {
    // Just went in: how hard you hit the water decides the splash.
    const fall = Math.max(0, -(p.vel[1] ?? 0));
    if (fall > 2 || moved > 0.02) {
      const strength = Math.min(1.6, 0.5 + fall / 6);
      const at = [p.pos[0], game.waterSurface(p.pos[0], p.pos[2]) ?? p.pos[1], p.pos[2]];
      view.effects.splash(at, strength);
      if (p === me) audio.play('plunge', { volume: 0.35 + 0.25 * Math.min(1, fall / 6) });
      else audio.play('plunge', { pos: p.pos, volume: 0.6, range: FOOTSTEP_RANGE * 1.5 });
    }
    s.stroke = 0.15;
  }
  s.swim = swimming;
  if (!swimming || moved > 1) return;
  const speed = Math.hypot(p.vel[0], p.vel[1], p.vel[2]);
  const moving = speed > 0.9;
  s.stroke -= dt * (moving ? 1 : 0.45);
  if (s.stroke > 0) return;
  s.stroke = SWIM_STROKE_TIME;
  const vol = moving ? 1 : 0.45;
  if (p === me) audio.play('swim', { volume: 0.32 * vol, jitter: 0.06 });
  else audio.play('swim', { pos: p.pos, volume: 0.6 * vol, jitter: 0.06, range: FOOTSTEP_RANGE });
}

function footsteps(p, dt, x, z) {
  let s = stepState.get(p.id);
  if (!s) { s = { timer: 0, foot: 0, x, z, air: false, swim: false, stroke: 0 }; stepState.set(p.id, s); }
  const moved = Math.hypot(x - s.x, z - s.z);
  s.x = x; s.z = z;
  swimSounds(p, s, dt, moved);
  if (!p.alive) { s.air = false; return; }
  if (p.swimming) { s.air = false; return; }
  const speed = Math.hypot(p.vel[0], p.vel[2]) / U;
  // CS-style: a step every FOOTSTEP_TIME while running; walking (shift) and
  // crouching are silent. The first step after starting to run is immediate.
  if (p.onGround && speed > FOOTSTEP_MIN_SPEED && moved < 1) {
    s.timer -= dt;
    if (s.timer <= 0) {
      s.timer += FOOTSTEP_TIME;
      if (s.timer < 0) s.timer = FOOTSTEP_TIME;
      const name = stepSound(p);
      // Your own steps are soft. Other players' steps are loud up close and
      // fade out completely by FOOTSTEP_RANGE, so you can tell how near they are.
      if (p === me) audio.play(name, { volume: 0.16, jitter: 0.05 });
      else audio.play(name, { pos: p.pos, volume: 0.5, jitter: 0.05, range: FOOTSTEP_RANGE });
    }
  } else {
    s.timer = Math.min(s.timer, 0.05);
  }
  if (!p.onGround) s.air = true;
  else if (s.air) {
    s.air = false;
    const ls = p.landSpeed ?? 0;
    if (ls > 3) {
      // CS plays a firm footstep on landing.
      if (isFirstPerson(p)) { audio.play(stepSound(p), { volume: 0.4 }); view.viewModel.land(ls); }
      else audio.play(stepSound(p), { pos: p.pos, volume: 0.6, range: FOOTSTEP_RANGE });
    }
  }
}

// Which way a body falls, like CS 1.6's death animations: a headshot
// snaps the head back and topples it, a shot in the back drops it on its
// face, otherwise it falls on its back or doubles over and crumples.
function dropBody(victim, e) {
  const v = view.views.get(victim.id);
  const shown = victim !== me && v?.man.root.visible;
  const pos = shown ? v.man.root.position : { x: victim.pos[0], y: victim.pos[1], z: victim.pos[2] };
  const yaw = shown ? v.man.root.rotation.y : victim === me ? input.yaw : victim.yaw;
  const d = e.dir;
  let kind = 'crumple', side = Math.random() < 0.5 ? -1 : 1;
  if (d && (d[0] || d[2])) {
    const fwd = -Math.sin(yaw) * d[0] - Math.cos(yaw) * d[2]; // > 0: shot from behind
    const lat = Math.cos(yaw) * d[0] - Math.sin(yaw) * d[2];
    if (Math.abs(lat) > 0.2) side = Math.sign(lat);
    kind = fwd > 0.35 ? 'forward' : e.headshot ? 'headshot' : Math.random() < 0.35 ? 'crumple' : 'back';
  }
  view.corpse({ x: pos.x, y: pos.y, z: pos.z, yaw, team: victim.team, kind, side, duck: victim.duckAmount ?? 0 });
}

function updateView(dt, alpha) {
  // The buy menu closes when the buy time runs out.
  if (buyMenu.open && me && !game.canBuy(me)) { setBuyMenu(false); buyTimeOver(); }
  // Characters.
  const eyeId = spec.mode === 'eye' && specActive() ? spec.id : null;
  for (const p of game.players) {
    const v = view.viewFor(p);
    const x = lerp(p.prevPos[0], p.pos[0], alpha);
    const y = lerp(p.prevPos[1], p.pos[1], alpha);
    const z = lerp(p.prevPos[2], p.pos[2], alpha);
    footsteps(p, dt, x, z);
    v.man.setTeam(p.team);
    // Someone standing right where your eyes are (two players on one spot)
    // would fill the screen from the inside, so they're not drawn.
    const inYourFace = me?.alive && Math.hypot(x - me.pos[0], z - me.pos[2]) < 0.6 && Math.abs(y - me.pos[1]) < 1.5;
    // First-person spectating puts the camera inside whoever we watch.
    const visible = p.alive && p !== me && !inYourFace && p.id !== eyeId;
    v.man.setVisible(visible);
    v.shadow.visible = visible;
    if (!visible) continue;
    const w = p.weapons[p.active];
    v.man.setWeapon(w ? w.id : null);
    v.man.setSilenced(!!w?.silenced);
    const yaw = p === me ? input.yaw : p.yaw;
    const pitch = p === me ? input.pitch : p.pitch;
    v.man.update({
      x, y, z, yaw, pitch, vx: p.vel[0], vz: p.vel[2],
      duck: lerp(p.prevDuck, p.duckAmount, alpha), onGround: p.onGround || !!p.swimming, reloading: p.reloading, spin: p.spin,
      planting: p.task?.kind === 'plant',
    }, dt);
    v.shadow.position.set(x, view.groundBelow(x, y, z) + 0.01, z);
  }
  view.updateCorpses(dt);
  view.syncDrops(game.drops, game.time);
  view.syncNades(game.nades, net ? 1 : alpha, game.time);
  view.effects.syncSmokes(game.smokes, game.time, (s, t) => game.smokeAmount(s, t), SMOKE_HEIGHT);
  view.syncObjective(game, alpha, dt, me?.alive ? me.id : null);
  bombBeeps();

  // Camera.
  const cam = view.camera;
  let underwater = false;
  let fov = settings.fov;
  let showVm = false;
  let punchP = 0, punchY = 0;
  if (!(me && me.alive)) { shakeP = 0; shakeY = 0; camPunchP = 0; camPunchY = 0; }
  const specOn = !!me && !me.alive && mode !== 'menu' && specActive();
  const specT = specOn && spec.mode !== 'free' ? spectateTarget() : null;
  if (me && me.alive && mode !== 'menu') {
    const duck = lerp(me.prevDuck, me.duckAmount, alpha);
    const eye = STAND_EYE + (DUCK_EYE - STAND_EYE) * duck;
    const err = net ? net.posError : null;
    const px = lerp(me.prevPos[0], me.pos[0], alpha) + (err ? err[0] : 0);
    const step = lerp(me.prevStepOffset ?? me.stepOffset, me.stepOffset, alpha);
    const py = lerp(me.prevPos[1], me.pos[1], alpha) - step + eye + (err ? err[1] : 0);
    const pz = lerp(me.prevPos[2], me.pos[2], alpha) + (err ? err[2] : 0);
    punchP = lerp(me.prevPunch[0], me.punch[0], alpha) * DEG;
    punchY = lerp(me.prevPunch[1], me.punch[1], alpha) * DEG;
    const punchEase = 1 - Math.exp(-dt / CAM_PUNCH_EASE);
    camPunchP += (punchP * CAM_PUNCH_SCALE - camPunchP) * punchEase;
    camPunchY += (punchY * CAM_PUNCH_SCALE - camPunchY) * punchEase;
    const shakeDecay = Math.exp(-dt * 12);
    shakeP *= shakeDecay;
    shakeY *= shakeDecay;
    cam.rotation.set(input.pitch + camPunchP + shakeP, input.yaw + camPunchY + shakeY, 0);
    cam.position.set(px, py, pz);
    const def = game.activeDef(me);
    if (def?.zoomLevels && me.zoom > 0) {
      // CS zoom FOVs are horizontal at 4:3; convert to vertical.
      const h = def.zoomLevels[me.zoom - 1] * DEG;
      fov = (2 * Math.atan(Math.tan(h / 2) * 0.75)) / DEG;
    }
    // A scope (sniper or the AUG / SG 552 sight) fills the screen.
    showVm = me.zoom === 0 || !def?.zoomLevels;
    audio.setListener(px, py, pz, input.yaw);
    underwater = game.underwater(px, py, pz);
  } else if (specOn && spec.mode === 'free') {
    // Free roam: fly around the map, through walls, like CS's free look.
    const b = settings.binds, t = input.touch;
    const keys = mode === 'playing' && !buyMenu.open && !consoleOpen && !chatOpen;
    const axis = (pos, neg) => (keys && input.has(pos) ? 1 : 0) - (keys && input.has(neg) ? 1 : 0);
    const fwd = Math.max(-1, Math.min(1, axis(b.forward, b.back) + t.fwd));
    const side = Math.max(-1, Math.min(1, axis(b.right, b.left) + t.side));
    const down = keys && (input.has(b.duck) || input.has('ShiftRight')) || t.duck ? 1 : 0;
    const slow = keys && input.has(b.walk);
    if (spec.boundsFor !== game.world) { spec.bounds = worldBounds(game.world); spec.boundsFor = game.world; }
    const [fx, fy, fz] = spec.fly(dt, input.yaw, input.pitch, fwd, side, down, slow);
    cam.position.set(fx, fy, fz);
    cam.rotation.set(input.pitch, input.yaw, 0);
    audio.setListener(fx, fy, fz, input.yaw);
    underwater = game.underwater(fx, fy, fz);
  } else if (specT && spec.mode === 'eye') {
    // First person: look through their eyes.
    const t = specT;
    const duck = lerp(t.prevDuck ?? t.duckAmount ?? 0, t.duckAmount ?? 0, alpha);
    const ex = lerp(t.prevPos[0], t.pos[0], alpha);
    const tStep = lerp(t.prevStepOffset ?? t.stepOffset ?? 0, t.stepOffset ?? 0, alpha);
    const ey = lerp(t.prevPos[1], t.pos[1], alpha) - tStep + STAND_EYE + (DUCK_EYE - STAND_EYE) * duck;
    const ez = lerp(t.prevPos[2], t.pos[2], alpha);
    cam.position.set(ex, ey, ez);
    // Their recoil kicks the view too (bots carry it; online others don't).
    if (t.punch && t.prevPunch) {
      punchP = lerp(t.prevPunch[0], t.punch[0], alpha) * DEG * CAM_PUNCH_SCALE;
      punchY = lerp(t.prevPunch[1], t.punch[1], alpha) * DEG * CAM_PUNCH_SCALE;
    }
    cam.rotation.set(t.pitch + punchP, t.yaw + punchY, 0);
    const def = game.activeDef(t);
    if (def?.zoomLevels && t.zoom > 0) {
      const h = def.zoomLevels[t.zoom - 1] * DEG;
      fov = (2 * Math.atan(Math.tan(h / 2) * 0.75)) / DEG;
    }
    showVm = !(t.zoom > 0 && def?.zoomLevels);
    audio.setListener(ex, ey, ez, t.yaw);
    underwater = game.underwater(ex, ey, ez);
  } else if (specT) {
    // Chase cam: watch them over the shoulder until next round.
    const t = specT;
    const tx = lerp(t.prevPos[0], t.pos[0], alpha), ty = lerp(t.prevPos[1], t.pos[1], alpha) + 1.55, tz = lerp(t.prevPos[2], t.pos[2], alpha);
    const f = [-Math.sin(t.yaw), -Math.cos(t.yaw)];
    // Pull back 2.6 m, less if a wall is in the way (eased so walls don't snap the cam).
    const bx = -f[0], bz = -f[1], by = 0.35;
    const len = Math.hypot(bx, by, bz);
    const hit = game.world.raycast(tx, ty, tz, bx / len, by / len, bz / len, 2.6);
    const wantBack = hit ? Math.max(0.3, hit.t - 0.25) : 2.6;
    chaseDist = wantBack < chaseDist ? wantBack : chaseDist + (wantBack - chaseDist) * (1 - Math.exp(-dt * 12));
    cam.position.set(tx + (bx / len) * chaseDist, ty + (by / len) * chaseDist, tz + (bz / len) * chaseDist);
    cam.rotation.set(t.pitch * 0.6 - 0.12, t.yaw, 0);
    audio.setListener(tx, ty, tz, t.yaw);
  } else if (me && !me.alive && mode !== 'menu') {
    // Death cam: rise above the body and look at the killer.
    const k = killInfo;
    const base = k?.pos ?? me.pos;
    const killer = k?.attacker ? game.getPlayer(k.attacker) : null;
    cam.position.set(base[0], base[1] + 3.2, base[2]);
    const target = killer && killer.alive ? _v.set(killer.pos[0], killer.pos[1] + 1.2, killer.pos[2]) : _v.set(base[0], base[1], base[2] - 0.01);
    const dx = target.x - cam.position.x, dy = target.y - cam.position.y, dz = target.z - cam.position.z;
    cam.rotation.set(Math.atan2(dy, Math.hypot(dx, dz)), Math.atan2(-dx, -dz), 0);
    audio.setListener(base[0], base[1] + 1.6, base[2], cam.rotation.y);
  } else {
    // Menu: slow orbit over the map.
    menuAngle += dt * 0.06;
    cam.position.set(Math.sin(menuAngle) * 34, 16, Math.cos(menuAngle) * 34);
    cam.rotation.set(-0.42, menuAngle, 0);
    audio.setListener(cam.position.x, cam.position.y, cam.position.z, menuAngle);
  }
  // Sniper scopes snap crisply behind the scope overlay; red-dot / unzoom eases smoothly.
  const activeDef = me && me.alive ? game.activeDef(me) : specT ? game.activeDef(specT) : null;
  const sniperSnap = !!activeDef?.scope && ((me?.alive ? me.zoom : specT?.zoom) > 0);
  if (sniperSnap || Math.abs(fov - curFov) < 0.05) curFov = fov;
  else curFov += (fov - curFov) * (1 - Math.exp(-dt * 26));
  view.setFov(curFov);
  input.sensScale = curFov / settings.fov;
  view.setUnderwater(underwater);
  audio.setUnderwater(underwater);
  if (underwaterEl.classList.contains('on') !== underwater) underwaterEl.classList.toggle('on', underwater);
  // Standing in smoke greys the screen out.
  const smokeK = mode === 'menu' ? 0 : smokeInside(cam.position);
  if (Math.abs(smokeK - smokeShown) > 0.01) { smokeShown = smokeK; smokeEl.style.opacity = smokeK.toFixed(2); }
  const aw = me?.weapons[me.active], adef = aw && WEAPONS[aw.id];
  touch?.setAltLabel(adef?.silencer ? 'SILENCER' : adef?.burst ? (aw.burst ? 'BURST' : adef.auto ? 'AUTO' : 'SEMI') : adef?.melee ? 'STAB' : 'SCOPE');
  touch?.setHasNade(!!me?.alive && NADE_SLOTS.some((s) => me.weapons[s]?.clip > 0));
  touch?.setHasBomb(!!me?.alive && !!me.weapons.c4);

  // Viewmodel.
  let [mdx, mdy] = input.takeFrameDelta();
  // Whoever's eyes we're in: you, or the player you spectate in first person.
  const fp = showVm ? (me?.alive ? me : specT && spec.mode === 'eye' ? specT : null) : null;
  const fpW = fp ? fp.weapons[fp.active] : null;
  if (fp) {
    view.viewModel.setWeapon(fpW ? fpW.id : null);
    view.viewModel.setTeam(fp.team);
  }
  if (fp && fp !== me) {
    // Sway from how they turn, as if it were mouse movement.
    const k = 0.022 * settings.sensitivity * DEG;
    if (specLook.id === fp.id) {
      let dy = fp.yaw - specLook.yaw;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      mdx = -dy / k; mdy = -(fp.pitch - specLook.pitch) / k;
    } else { mdx = 0; mdy = 0; }
    specLook.id = fp.id; specLook.yaw = fp.yaw; specLook.pitch = fp.pitch;
  } else specLook.id = null;
  const vmP = fp ?? me;
  view.viewModel.update(dt, {
    mouseDX: mdx, mouseDY: mdy, speed: vmP ? Math.hypot(vmP.vel[0], vmP.vel[2]) : 0, onGround: (vmP?.onGround || vmP?.swimming) ?? true,
    reloading: vmP?.reloading ?? false, spin: vmP?.spin ?? 0, visible: !!fp,
    silenced: !!fpW?.silenced, silencing: fp?.silencing ?? 0,
    plant: fp && fp.task?.kind === 'plant' ? ((fp === me ? gunTime() : game.time) - fp.task.start) / (fp.task.end - fp.task.start) : -1,
  });
  view.effects.update(dt);

  // HUD.
  if (lastVoiceKey || voice.talking || voice.speakers.size) renderVoiceHud();
  if (me && mode !== 'menu') {
    const def = game.activeDef(me);
    const w = game.activeWeapon(me);
    let spreadPx = 0;
    if (def) {
      const s = game.currentSpread(me, def, undefined, gunTime());
      const h = innerHeight;
      spreadPx = Math.min(80, (s * 0.5 * (h / 2)) / Math.tan((fov * DEG) / 2)) + Math.hypot(me.punch[0], me.punch[1]) * 1.5;
    }
    let reloadFrac = null;
    if (me.reloading && def && !def.shellReload) reloadFrac = 1 - (me.reloadEnd - gunTime()) / def.reload;
    // CS 1.6 keeps the crosshair dead center (expanding dynamically with spread & recoil)
    // while camera kicks 1x punch and bullets rise 2x punch (1x above the crosshair).
    const chOffset = null;
    // Spectating in first person shows their crosshair (and scope) instead.
    let eye = null;
    if (!me.alive && specT && spec.mode === 'eye') {
      const tdef = game.activeDef(specT);
      let px = 0;
      if (tdef && !tdef.melee) {
        let s2 = NaN;
        try { s2 = game.currentSpread(specT, tdef); } catch { /* online: others carry no gun state */ }
        if (Number.isFinite(s2)) px = Math.min(80, (s2 * 0.5 * (innerHeight / 2)) / Math.tan((fov * DEG) / 2));
        if (specT.punch) px += Math.hypot(specT.punch[0], specT.punch[1]) * 1.5;
      }
      eye = { def: tdef, spreadPx: px, scoped: scopeKind(specT, tdef) };
    }
    hud.update(dt, { p: me, def, w, spreadPx, reloadFrac, showFps: settings.showFps, scoped: me.alive && scopeKind(me, def), chOffset, eye });
    document.body.classList.toggle('mode-gungame', game.mode === 'gungame');
    hud.top({ mode: game.mode, myTeam: me.team, scores: game.objective ? game.rounds : game.teamKills, players: game.players, meId: me.id });
    refreshScoreboard(dt);
    hud.message(centerMessage());
    if (specActive() && !buyMenu.open) hud.prompt(spectatePrompt(), 'spec');
    else hud.prompt(pickupPrompt() || objectivePrompt());
    roundHud();
    buyHud();
  } else {
    hud.update(dt, { p: null, showFps: settings.showFps });
    hud.buyTimer(null);
    hud.roundTimer('');
    hud.task(null);
    hud.bombTag(false);
  }
}

// Buy time countdown under the score panel. It starts with the freeze
// countdown and hides once buying closes.
function buyHud() {
  if (!game.canBuy(me)) { hud.buyTimer(null); return; }
  const left = game.buyDeadline(me) - game.time;
  hud.buyTimer(Math.max(0, Math.ceil(left)));
}

// ---------- Objective rounds: HUD, spectating, bomb beeps ----------

function clock(sec) {
  sec = Math.max(0, Math.ceil(sec));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

function roundHud() {
  if (!game.objective) { hud.roundTimer(''); hud.task(null); hud.bombTag(false); return; }
  const r = game.round, b = game.bomb, t = game.time;
  if (b.state === 'planted') hud.roundTimer('BOMB', 'bomb');
  else if (r.state === 'freeze') hud.roundTimer(clock(r.endsAt - r.freezeEnd));
  else if (r.state === 'live') hud.roundTimer(clock(r.endsAt - t), r.endsAt - t < 15 ? 'low' : '');
  else hud.roundTimer(clock(0));
  hud.bombTag(me.alive && b.state === 'carried' && b.carrier === me.id);
  const task = me.alive ? me.task : null;
  if (task) hud.task((t - task.start) / (task.end - task.start), task.kind === 'plant' ? 'PLANTING THE BOMB' : me.defuser ? 'DEFUSING (KIT)' : 'DEFUSING');
  else hud.task(null);
}

// While dead in a round you spectate, CS 1.6 style (see client/spectator.js).
// It starts two seconds after you die, once the death cam has shown the killer.
function specActive() {
  if (!game.objective || !me || me.alive) return false;
  return !(killInfo && game.time - (killInfo.time ?? 0) < 2);
}

// The player being watched (teammates first, then anyone), or null.
function spectateTarget() {
  if (!specActive()) { spec.id = null; return null; }
  return spec.target(game.players, me);
}

// Click / right-click: next / previous player. Jump: next camera mode.
// Returns true when spectating took the press.
function spectateButton(id) {
  if (mode !== 'playing' || !specActive()) return false;
  if (id === 'fire' || id === 'alt') {
    if (spec.cycle(game.players, me, id === 'alt' ? -1 : 1)) audio.play('beep', { volume: 0.25 });
    return true;
  }
  if (id === 'use') {
    // Teams: take over the teammate bot you're watching.
    const t = spec.mode === 'free' ? null : spectateTarget();
    if (t && game.canTakeOver(me, t)) pendingActions.push({ type: 'takeover', id: t.id });
    return true;
  }
  if (id === 'jump') {
    const c = view.camera;
    spec.nextMode([c.position.x, c.position.y, c.position.z]);
    // Free roam starts looking the way the camera already looks.
    if (spec.mode === 'free') input.setAngles(c.rotation.y, Math.max(-1.5, Math.min(1.5, c.rotation.x)));
    return true;
  }
  return false;
}

// Bottom bar while spectating: who, how, and the controls.
function spectatePrompt() {
  const t = spec.mode === 'free' ? null : spectateTarget();
  const who = t ? `<span class="team-${t.team}">${escapeHtml(t.name)}</span> <small>${Math.max(0, Math.ceil(t.health))} HP</small> · ` : '';
  const help = TOUCH
    ? 'FIRE next · SCOPE previous · JUMP camera'
    : `<kbd>Click</kbd> next · <kbd>Right-click</kbd> previous · <kbd>${keyName(settings.binds.jump)}</kbd> camera`;
  const take = t && game.canTakeOver(me, t)
    ? `<br><span class="spec-take">${TOUCH ? 'USE' : `<kbd>${keyName(settings.binds.use)}</kbd>`} Take control of this bot</span>` : '';
  return `${who}${SPEC_LABELS[spec.mode]}${take}<br><span class="spec-help">${help}</span>`;
}

// The planted bomb beeps faster and faster, like the real thing: one single
// beep each time, a touch higher in the last few seconds.
function bombBeeps() {
  const b = game.bomb;
  if (mode === 'menu' || game.objective !== 'bomb' || b.state !== 'planted') return;
  if (game.time < nextBeep) return;
  const left = Math.max(0, b.explodeAt - game.time);
  const gap = bombBeepInterval(left);
  nextBeep = game.time + gap;
  view.flashBomb(game.time, Math.min(0.12, gap * 0.5));
  const rate = left > 5 ? 1 : 1 + 0.03 * (5 - left);
  audio.play('bombBeep', { pos: b.pos, volume: 0.55, jitter: 0, rate });
}

// "Hold E to plant" and friends.
function objectivePrompt() {
  if (!game.objective || !me.alive || buyMenu.open) return '';
  const k = `<kbd>${keyName(settings.binds.use)}</kbd>`;
  const b = game.bomb;
  if (game.objective === 'bomb') {
    if (me.task) return '';
    if (canPlant(game, me)) {
      if (me.active !== 'c4') return `Press <kbd>${TOUCH ? 'C4' : keyName(settings.binds.bomb)}</kbd> to take out the bomb`;
      return `Hold ${k} or <kbd>${TOUCH ? 'FIRE' : 'Click'}</kbd> to plant the bomb`;
    }
    if (b.state === 'carried' && b.carrier === me.id) return siteAt(game.map, me.pos) ? '' : `<small style="opacity:.75">You have the bomb: plant it at site A or B</small>`;
    if (canDefuse(game, me)) return `Hold ${k} to defuse${me.defuser ? ' (kit)' : ''}`;
    return '';
  }
  const h = hostageInReach(game, me);
  if (!h) return '';
  if (h.state === 'follow' && h.leader === me.id) return `${k} Tell the hostage to wait`;
  if (me.team === 'blue' && h.state !== 'rescued' && h.state !== 'dead') return `${k} Lead the hostage`;
  return '';
}

// What wins the match, under the top bar.
function goalText() {
  if (game.objective) {
    const n = `ROUND ${game.round.n} · FIRST TO ${game.roundLimit()} ROUNDS`;
    if (game.objective === 'bomb') {
      const b = game.bomb;
      if (b.state === 'planted') return me.team === 'blue' ? `${n} · DEFUSE THE BOMB AT ${b.site}` : `${n} · GUARD THE BOMB AT ${b.site}`;
      return me.team === 'red' ? `${n} · PLANT THE BOMB AT A OR B` : `${n} · DEFEND SITES A AND B`;
    }
    const left = game.hostages.filter((h) => h.state !== 'rescued' && h.state !== 'dead').length;
    return me.team === 'blue' ? `${n} · RESCUE THE HOSTAGES (${left} LEFT)` : `${n} · GUARD THE HOSTAGES (${left} LEFT)`;
  }
  if (game.mode === 'teams') return `FIRST TEAM TO ${game.killLimit()} KILLS`;
  if (game.mode === 'gungame') {
    let lead = null;
    for (const p of game.players) if (!lead || ggRank(p, lead) < 0) lead = p;
    const lv = (p) => Math.min(GG_LADDER.length, (p.ggLevel ?? 0) + 1);
    const leader = lead && lead.ggLevel > 0 ? ` · LEADER ${lead === me ? 'YOU' : lead.name.toUpperCase()} ${lv(lead)}` : '';
    const lvl = me.ggLevel ?? 0;
    const next = lvl >= GG_LAST ? 'KNIFE KILL TO WIN' : `NEXT: ${WEAPONS[ggWeapon(lvl + 1)].name.toUpperCase()}`;
    return `LEVEL ${lv(me)}/${GG_LADDER.length} · ${next}${leader}`;
  }
  let lead = null;
  for (const p of game.players) if (!lead || p.kills > lead.kills) lead = p;
  const leader = lead && lead.kills > 0 ? ` · LEADER ${lead === me ? 'YOU' : lead.name.toUpperCase()} ${lead.kills}` : '';
  return `FIRST TO ${game.killLimit()} KILLS${leader}`;
}

// Big text in the middle: the winner, the start countdown, or how you died.
function centerMessage() {
  const t = game.time, m = game.match;
  if (m.state === 'over') {
    // The winner goes on top of the final scoreboard, which stays up until
    // everyone goes back to the main menu (matchOverToMenu).
    const secs = Math.max(0, Math.ceil(m.endsAt - t));
    const who = m.winnerTeam
      ? `<span class="win team-${m.winnerTeam}">${m.winnerTeam === 'red' ? 'RED' : 'BLUE'} TEAM WINS</span>`
      : `<span class="win">${m.winner === me.id ? 'YOU WIN!' : `${escapeHtml(m.winnerName).toUpperCase()} WINS`}</span>`;
    const title = `${who}<small>Back to the main menu in ${secs}</small>`;
    if (scoresForced !== title) { scoresForced = title; showScoreboard(true, title); }
    return '';
  }
  if (scoresForced !== null) { scoresForced = null; showScoreboard(false); }
  const r = game.round;
  if (game.objective && r.state === 'end') {
    const reasons = {
      bomb: 'The bomb exploded', defused: 'The bomb was defused', eliminated: 'Enemy team eliminated',
      time: game.objective === 'bomb' ? 'The bomb was never planted' : 'The hostages were not rescued', rescued: 'All hostages rescued',
    };
    const w = r.winner === 'red' ? 'RED' : 'BLUE';
    return `<span class="round-win team-${r.winner}">${w} WINS THE ROUND</span><small>${reasons[r.reason] ?? ''} · ${game.rounds.red} - ${game.rounds.blue}</small>`;
  }
  if (alertMsg && performance.now() < alertMsg.until) return alertMsg.html;
  if (me.alive && game.frozen(me)) {
    const n = Math.max(1, Math.ceil(me.frozenUntil - t));
    if (n !== lastCount) { lastCount = n; audio.play('beep', { volume: 0.5 }); }
    const what = game.objective ? `Round ${r.n} · ${me.team === 'red' ? 'Red' : 'Blue'} team · buy now (${keyName(settings.binds.buy)}, ammo ${keyName(settings.binds.buyAmmo)})` : 'Get ready';
    return `<span class="count">${n}</span><small>${what}</small>`;
  }
  if (lastCount !== null) {
    lastCount = null;
    if (me.alive) { goUntil = performance.now() + 700; audio.play('go', { volume: 0.55 }); }
  }
  if (performance.now() < goUntil) return '<span class="count go">GO!</span>';
  if (performance.now() < teamMsgUntil) {
    return `<span class="team-${me.team}">You joined ${me.team === 'red' ? 'Red' : 'Blue'} team</span>`;
  }
  if (!me.alive && game.objective) {
    const k = killInfo;
    const killer = k?.attacker ? game.getPlayer(k.attacker) : null;
    if (killer && game.time - (k.time ?? 0) < 2) return `Killed by ${escapeHtml(killer.name)}<small>You're out until the next round</small>`;
    return `<small>You're out until the next round</small>`;
  }
  if (!me.alive) {
    const k = killInfo;
    const killer = k?.attacker ? game.getPlayer(k.attacker) : null;
    const secs = Math.max(0, Math.ceil(me.respawnAt - t));
    const how = k?.weapon ? `${WEAPONS[k.weapon].name}${k.headshot ? ' · headshot' : ''}${k.wallbang ? ' · through the wall' : ''}` : '';
    return killer ? `Killed by ${escapeHtml(killer.name)}<small>${how} · respawning in ${secs}</small>` : `<small>Respawning in ${secs}</small>`;
  }
  return '';
}

// "G  Pick up AK47" when a gun on the ground is in reach.
function pickupPrompt() {
  if (!me.alive || buyMenu.open) return '';
  const d = game.pickupTarget(me, input.yaw);
  if (!d) return '';
  const def = WEAPONS[d.weapon.id];
  const cur = me.weapons[def.slot];
  const swap = cur ? ` <small style="opacity:.6">(drops your ${WEAPONS[cur.id].name})</small>` : '';
  return `<kbd>${keyName(settings.binds.drop)}</kbd> Pick up ${def.name}${swap}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

// ---------- Main loop ----------

// The clock our own gun runs on. Online it's predicted ahead of the server
// time the rest of the world is drawn at.
function gunTime() {
  return net?.ready ? net.predTime : game.time;
}

// Online: same 120 Hz cmd cadence as practice, but the cmds go to the server
// and only our own movement is predicted locally. The server keeps running
// while we're paused, so we keep sending (empty) cmds.
function netFrame(dt) {
  if (net.ready) {
    acc += dt;
    let steps = 0;
    while (acc >= TICK_DT) {
      const cmd = mode === 'playing' ? input.buildCmd() : { ...emptyCmd(), yaw: input.yaw, pitch: input.pitch };
      if (pendingActions.length) { cmd.actions = pendingActions; pendingActions = []; }
      net.tick(cmd);
      acc -= TICK_DT;
      if (++steps >= 24) { acc = 0; break; }
    }
  }
  game.time = net.serverTime();
  stepNades(dt);
  for (const e of net.drainEvents()) handleEvent(e);
  for (let i = timers.length - 1; i >= 0; i--) if (game.time >= timers[i].t) { timers[i].fn(); timers.splice(i, 1); }
  if (net?.ready) {
    hud.ping(net.rtt);
    hud.room(game.mode, game.players.filter((p) => !p.isBot).length);
  }
}

// How deep in a smoke cloud the camera is: 0 outside, up to ~0.95 in the
// middle of a full cloud.
function smokeInside(c) {
  let k = 0;
  for (const s of game.smokes) {
    const a = game.smokeAmount(s);
    if (a <= 0) continue;
    const r = s.radius * (0.45 + 0.55 * Math.min(1, a * 1.4));
    const dx = (c.x - s.pos[0]) / r, dz = (c.z - s.pos[2]) / r;
    const dy = (c.y - s.pos[1] - SMOKE_HEIGHT * 0.4) / (SMOKE_HEIGHT * 0.6);
    const d = Math.hypot(dx, dy, dz);
    if (d < 1) k = Math.max(k, a * Math.min(0.95, (1 - d) * 2.2));
  }
  return k;
}

// Online: grenades arrive with each snapshot (30 Hz); in between, fly them
// on so they move smoothly. The next snapshot corrects any drift.
function stepNades(dt) {
  const g = GRAVITY * NADE_GRAVITY;
  for (const n of game.nades) {
    if (n.rest) continue;
    n.vel[1] -= g * dt;
    const sp = Math.hypot(n.vel[0], n.vel[1], n.vel[2]);
    if (sp < 1e-4) continue;
    const step = sp * dt;
    const h = game.world.raycast(n.pos[0], n.pos[1], n.pos[2], n.vel[0] / sp, n.vel[1] / sp, n.vel[2] / sp, step + 0.06);
    if (h) continue; // about to bounce: wait for the server's version
    n.pos[0] += n.vel[0] * dt; n.pos[1] += n.vel[1] * dt; n.pos[2] += n.vel[2] * dt;
  }
}

// When a match is won, the winner and final scoreboard show for
// MATCH_OVER_TIME, then everyone goes back to the main menu. We leave just
// before the game (or the server, online) would start the next match.
let matchOverSeen = false;
function matchOverToMenu() {
  if (!me || mode === 'menu') { matchOverSeen = false; return; }
  const m = game.match;
  if (m.state === 'over') matchOverSeen = true;
  if (!matchOverSeen || (m.state === 'over' && game.time < m.endsAt - 0.25)) return;
  matchOverSeen = false;
  // No "won the match" line on the menu: the winner already showed on the
  // final scoreboard (Kenny, 2026-11-25).
  const status = '';
  if (scoresForced !== null) { scoresForced = null; showScoreboard(false); }
  if (net) return leaveOnline(status);
  clearPlayers();
  killInfo = null;
  timers.length = 0;
  showMenu(status);
}

// Enforce the Max FPS cap (60..240) without throttling the 120 Hz simulation.
// Returns the elapsed render dt in seconds when a frame is due, or 0 to skip.
function takeRenderDt(now, dt) {
  const maxFps = settings.maxFps || 240;
  const frameMs = 1000 / maxFps;
  const grace = Math.min(1.5, frameMs * 0.2);
  if (lastRender !== 0 && now + grace < nextRenderAt) return 0;
  const rdt = lastRender === 0 ? dt : Math.min(0.1, (now - lastRender) / 1000);
  lastRender = now;
  nextRenderAt = nextRenderAt === 0 || now - nextRenderAt > frameMs
    ? now + frameMs
    : nextRenderAt + frameMs;
  return rdt;
}

function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;

  if (mode === 'menu' && !net) {
    // Live 3D orbiting map backdrop with no bots/players and no sim ticks.
    const preview = menuPreviewCanvas();
    if (!preview && now >= menuRotateAt) {
      pickRandomMenuMap();
      menuRotateAt = now + MENU_MAP_ROTATE_MS;
    }
    const rdt = takeRenderDt(now, dt);
    if (rdt > 0) {
      orbitMenuCamera(rdt);
      view.render();
      if (preview) blitOrbitPreview(preview);
    }
    requestAnimationFrame(frame);
    return;
  }

  if (net) {
    netFrame(dt);
  } else if (mode !== 'paused') {
    acc += dt;
    let steps = 0;
    while (acc >= TICK_DT) {
      const cmds = new Map();
      if (me) {
        const cmd = mode === 'playing' ? input.buildCmd() : { ...emptyCmd(), yaw: input.yaw, pitch: input.pitch };
        if (pendingActions.length) { cmd.actions = pendingActions; pendingActions = []; }
        cmds.set(me.id, cmd);
      }
      for (const [id, b] of brains) cmds.set(id, b.think(TICK_DT));
      game.tick(cmds);
      for (const e of game.drainEvents()) handleEvent(e);
      for (let i = timers.length - 1; i >= 0; i--) if (game.time >= timers[i].t) { timers[i].fn(); timers.splice(i, 1); }
      acc -= TICK_DT;
      if (++steps >= 24) { acc = 0; break; } // tab was in background
    }
  }
  matchOverToMenu();
  const rdt = takeRenderDt(now, dt);
  if (rdt > 0) {
    if (mode === 'menu' && !net) {
      orbitMenuCamera(rdt);
      view.render();
    } else {
      if (net) net.interpolate();
      updateView(rdt, Math.min(1, acc / TICK_DT));
      view.render();
    }
  }
  requestAnimationFrame(frame);
}

// Direct invite link: ?room=<id> joins that server right away.
{
  const joinParam = parseRoomInput(new URLSearchParams(location.search).get('room'));
  if (joinParam) connectRoom(joinParam);
}

$('loading').classList.add('hidden');
requestAnimationFrame(frame);

// Handy for debugging in the console.
window.stickshooter = { game, view, settings, input, hud, music, audio, get me() { return me; }, get net() { return net; } };
