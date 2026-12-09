// One Durable Object per room. It runs the same src/sim Game the browser runs
// offline, at the same fixed 120 Hz, and is the authority on every hit.
//
// Each tick it consumes one cmd per human (Quake/CS style cmd queue), lets
// server-side bots think, ticks the Game, and every SNAP_EVERY ticks sends each
// client a snapshot with the last cmd seq it consumed so the client can
// reconcile its prediction.
import { DurableObject } from 'cloudflare:workers';
import { Game } from '../src/sim/game.js';
import { BotBrain } from '../src/sim/bot.js';
import { runAdmin, MAX_BOTS } from '../src/sim/admin.js';
import { TICK_DT, TICK_RATE, BOT_NAMES, cleanWinLimit } from '../src/sim/constants.js';
import { MAPS, getMap, DEFAULT_MAP } from '../src/maps/index.js';
import {
  PROTOCOL_VERSION, SNAP_EVERY, MAX_HUMANS, BOT_FILL,
  packOwn, packOther, packDrops, packNades, packSmokes,
  cleanName, cleanChat, cleanMap, cleanRegion, cleanServerName, roomMode, roomRegion,
} from '../src/net/protocol.js';
import { wrapServerVoice } from '../src/net/voiceCodec.js';
import { createClientState, enqueueCmds, nextStepsForClient, LagHistory } from '../src/net/server.js';

// Wrong admin passwords a connection may try before it's ignored.
const MAX_ADMIN_FAILS = 5;
const LOOP_MS = 1000 / 60;
const LOBBY_ROOM = '__lobby__';
const MAX_CUSTOM_SERVERS = 50;
const EMPTY_TTL_MS = 20_000; // grace period for creator to connect before auto-closing
const STALE_TTL_MS = 900_000; // hard stale expiry (15 min)

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.game = new Game(getMap(DEFAULT_MAP));
    this.clients = new Map(); // ws -> client
    this.brains = new Map(); // bot id -> BotBrain
    this.history = new LagHistory(); // recent tick states for lag compensation
    this.loop = null;
    // Bot count an admin or custom room asked for (null = the usual BOT_FILL), and their skill.
    this.botTarget = null;
    this.difficulty = 'normal';
    this.meta = null; // custom server metadata (persisted across hibernation)
    this.metaLoaded = false;
    this.hadHumans = false;
    this.game.lagComp = (shooter) => this.rewind(shooter);
  }

  async ensureMeta() {
    if (this.metaLoaded) return this.meta;
    this.metaLoaded = true;
    const saved = await this.ctx.storage.get('meta').catch(() => null);
    if (saved) {
      this.meta = saved;
      if (!saved.closed && !this.humans()) {
        if (saved.map && MAPS[saved.map] && saved.map !== this.game.map.id) this.game.setMap(MAPS[saved.map]);
        if (saved.mode && saved.mode !== this.game.mode) this.game.setMode(saved.mode);
        if (saved.weapons) this.game.setWeaponFilter(saved.weapons);
        if (saved.winLimit != null) this.game.setWinLimit(saved.winLimit);
        if (Number.isInteger(saved.bots) && saved.bots > 0) this.botTarget = saved.bots;
      }
    }
    return this.meta;
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected a WebSocket', { status: 426 });
    }
    await this.ensureMeta();
    // The room's name decides its mode (public = FFA, public-teams = Teams).
    // The socket remembers it in case the object hibernates before hello.
    const room = decodeURIComponent(new URL(request.url).pathname.split('/').pop() ?? '').toLowerCase();
    const mode = this.meta?.mode ?? roomMode(room);
    if (!this.meta?.closed && !this.humans() && this.game.mode !== mode) this.game.setMode(mode);
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ mode, room });
    if (this.meta?.closed) {
      server.close(4003, 'This server has closed.');
    } else if (this.humans() >= MAX_HUMANS) {
      server.send(JSON.stringify({ t: 'full' }));
      server.close(4001, 'Room is full');
    } else {
      this.clients.set(server, this.newClient());
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  newClient() {
    return createClientState();
  }

  // RPC: configure a newly created custom server before the creator joins.
  async configure({ id, name, region, mode, map, weapons, bots = 0, winLimit = null, unlisted = false }) {
    const cleanM = cleanMap(map, MAPS) ?? DEFAULT_MAP;
    const cleanMode = ['ffa', 'teams', 'gungame'].includes(mode) ? mode : 'ffa';
    const cleanReg = cleanRegion(region);
    const cleanBots = Math.max(0, Math.min(16, Math.round(+bots) || 0));
    const cleanWin = cleanMode === 'gungame' ? null : cleanWinLimit(winLimit, cleanMode, MAPS[cleanM]);
    this.meta = {
      id,
      name: cleanServerName(name),
      region: cleanReg,
      mode: cleanMode,
      map: cleanM,
      weapons: weapons ?? 'all',
      bots: cleanBots,
      winLimit: cleanWin,
      unlisted: !!unlisted,
      custom: true,
      closed: false,
      createdAt: Date.now(),
    };
    this.metaLoaded = true;
    this.hadHumans = false;
    this.game.setMap(MAPS[cleanM]);
    this.game.setMode(cleanMode);
    this.game.setWeaponFilter(this.meta.weapons);
    this.game.setWinLimit(cleanWin);
    this.botTarget = cleanBots > 0 ? cleanBots : null;
    await this.ctx.storage.put('meta', this.meta);
    // If no real player joins within EMPTY_TTL_MS, automatically shut down.
    await this.ctx.storage.setAlarm(Date.now() + EMPTY_TTL_MS).catch(() => {});
    return this.roomInfo();
  }

  // Auto-shutdown alarm: closes a custom server if no real players ever joined.
  async alarm() {
    await this.ensureMeta();
    if (this.meta?.custom && !this.meta.closed && !this.humans()) {
      await this.shutdown();
    }
  }

  // Permanently shut down an empty custom server and unlist it from the browser.
  async shutdown() {
    this.stop();
    this.botTarget = null;
    this.fillBots();
    const id = this.meta?.id;
    this.meta = { id, custom: true, closed: true };
    this.metaLoaded = true;
    await this.ctx.storage.put('meta', this.meta).catch(() => {});
    await this.ctx.storage.deleteAlarm().catch(() => {});
    if (id && this.env?.ROOMS) {
      const lobby = this.env.ROOMS.get(this.env.ROOMS.idFromName(LOBBY_ROOM));
      await lobby.registryRemove(id).catch(() => {});
    }
  }

  // RPC for GET /api/rooms and GET /api/servers.
  humanCount() { return this.humans(); }
  async roomInfo() {
    await this.ensureMeta();
    const winLimit = this.game.mode === 'gungame' ? null : (this.game.objective ? this.game.roundLimit() : this.game.killLimit());
    return {
      id: this.meta?.id ?? null,
      name: this.meta?.name ?? null,
      region: this.meta?.region ?? null,
      mode: this.game.mode,
      map: this.game.map.id,
      weapons: this.game.weaponFilter,
      winLimit,
      humans: this.humans(),
      bots: this.brains.size,
      maxHumans: MAX_HUMANS,
      custom: !!this.meta?.custom,
      unlisted: !!this.meta?.unlisted,
      closed: !!this.meta?.closed,
      createdAt: this.meta?.createdAt ?? 0,
    };
  }

  // Lightweight RPC used by GET /api/ping/:region to measure live RTT to a region.
  ping() { return { ok: true, time: Date.now() }; }

  // ---------- Server Browser registry RPCs (called on the __lobby__ DO) ----------

  async registryList() {
    const map = (await this.ctx.storage.get('registry')) ?? {};
    const now = Date.now();
    let dirty = false;
    for (const [id, e] of Object.entries(map)) {
      const age = now - (e.updatedAt ?? 0);
      if ((e.humans <= 0 && age > EMPTY_TTL_MS) || age > STALE_TTL_MS) {
        delete map[id];
        dirty = true;
      }
    }
    if (dirty) await this.ctx.storage.put('registry', map);
    return Object.values(map);
  }

  async registryUpsert(entry) {
    if (!entry?.id) return;
    const map = (await this.ctx.storage.get('registry')) ?? {};
    map[entry.id] = { ...entry, updatedAt: Date.now() };
    const entries = Object.entries(map);
    if (entries.length > MAX_CUSTOM_SERVERS) {
      entries.sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0));
      for (const [id] of entries.slice(0, entries.length - MAX_CUSTOM_SERVERS)) delete map[id];
    }
    await this.ctx.storage.put('registry', map);
  }

  async registryRemove(id) {
    const map = (await this.ctx.storage.get('registry')) ?? {};
    if (id in map) {
      delete map[id];
      await this.ctx.storage.put('registry', map);
    }
  }

  syncRegistry() {
    if (!this.meta?.custom || this.meta.unlisted || !this.env?.ROOMS) return;
    const lobby = this.env.ROOMS.get(this.env.ROOMS.idFromName(LOBBY_ROOM));
    const humans = this.humans();
    if (this.meta.closed || (humans === 0 && this.hadHumans)) {
      this.ctx.waitUntil(lobby.registryRemove(this.meta.id).catch(() => {}));
      return;
    }
    const winLimit = this.game.mode === 'gungame' ? null : (this.game.objective ? this.game.roundLimit() : this.game.killLimit());
    this.ctx.waitUntil(lobby.registryUpsert({
      id: this.meta.id,
      name: this.meta.name,
      region: this.meta.region,
      mode: this.game.mode,
      map: this.game.map.id,
      weapons: this.game.weaponFilter,
      winLimit,
      humans,
      bots: this.brains.size,
      maxHumans: MAX_HUMANS,
      custom: true,
      official: false,
      createdAt: this.meta.createdAt ?? Date.now(),
    }).catch(() => {}));
  }

  humans() {
    let n = 0;
    for (const c of this.clients.values()) if (c.player) n++;
    return n;
  }

  async webSocketMessage(ws, data) {
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      this.voice(ws, data);
      return;
    }
    if (typeof data !== 'string' || data.length > 16384) return;
    // A socket can outlive our in-memory state if the object hibernated
    // between connecting and saying hello.
    let c = this.clients.get(ws);
    if (!c) this.clients.set(ws, (c = this.newClient()));
    let msg;
    try { msg = JSON.parse(data); } catch { return; }

    if (msg.t === 'hello' && !c.player) {
      // A tab still running an older build can't play with the new one, and
      // would otherwise end up alone; tell it to refresh.
      if (msg.v !== PROTOCOL_VERSION) {
        ws.close(4002, 'A new version is out. Refresh the page to play online.');
        this.clients.delete(ws);
        return;
      }
      await this.ensureMeta();
      if (this.meta?.closed) {
        ws.close(4003, 'This server has closed.');
        this.clients.delete(ws);
        return;
      }
      const att = ws.deserializeAttachment() ?? {};
      const room = this.meta?.id ?? att.room ?? 'public';
      const mode = this.meta?.mode ?? att.mode;
      const first = !this.humans();
      // In public rooms, the first person into an empty room picks the
      // map and weapon filter; custom servers keep their configured settings.
      if (!this.meta?.custom) {
        const map = cleanMap(msg.map, MAPS);
        if (first && map && map !== this.game.map.id) this.game.setMap(MAPS[map]);
        if (mode && first && this.game.mode !== mode) this.game.setMode(mode);
        if (first) this.game.setWeaponFilter(msg.weapons);
        if (first && msg.winLimit != null) this.game.setWinLimit(msg.winLimit);
      } else if (first && this.meta.bots > 0) {
        this.botTarget = this.meta.bots;
      }
      const p = this.game.addPlayer({ name: cleanName(msg.name) });
      c.player = p;
      this.hadHumans = true;
      this.ctx.waitUntil(this.ctx.storage.deleteAlarm().catch(() => {}));
      this.fillBots();
      // The first person into an empty room starts a fresh match; anyone
      // else joins the one in progress. Either way there's a short countdown.
      if (first) this.game.restartMatch();
      else this.game.join(p);
      const winLimit = this.game.mode === 'gungame' ? null : (this.game.objective ? this.game.roundLimit() : this.game.killLimit());
      ws.send(JSON.stringify({
        t: 'welcome', v: PROTOCOL_VERSION, id: p.id,
        room, roomName: this.meta?.name ?? null, region: this.meta?.region ?? roomRegion(room),
        mode: this.game.mode, map: this.game.map.id, weapons: this.game.weaponFilter, winLimit, time: this.game.time,
        tickRate: TICK_RATE, snapEvery: SNAP_EVERY,
      }));
      this.start();
      this.syncRegistry();
    } else if (msg.t === 'cmds' && c.player && Array.isArray(msg.cmds)) {
      enqueueCmds(c, msg);
    } else if (msg.t === 'name' && c.player) {
      c.player.name = cleanName(msg.name);
    } else if (msg.t === 'chat' && c.player) {
      this.chat(c, msg);
    } else if (msg.t === 'admin' && c.player) {
      this.admin(ws, c, msg);
    } else if (msg.t === 'ping') {
      ws.send(JSON.stringify({ t: 'pong', c: msg.c, time: this.game.time }));
    }
  }

  // Broadcast a sanitized player chat message to everyone in the room,
  // capped at 5 messages per 4 seconds per player to prevent spam floods.
  chat(c, msg) {
    const text = cleanChat(msg.text);
    if (!text) return;
    const now = Date.now();
    const recent = (c.chatTimes ??= []).filter((t) => now - t < 4000);
    if (recent.length >= 5) { c.chatTimes = recent; return; }
    recent.push(now);
    c.chatTimes = recent;
    const p = c.player;
    const out = JSON.stringify({ t: 'chat', id: p.id, name: p.name, team: p.team, text });
    for (const [sock, cl] of this.clients) {
      if (cl.player) try { sock.send(out); } catch { /* closing */ }
    }
  }

  // Relay a binary mu-law voice packet to every other joined player in the room.
  voice(ws, data) {
    const c = this.clients.get(ws);
    if (!c?.player) return;
    const now = Date.now();
    if (now - (c.voiceWin ?? 0) >= 1000) {
      c.voiceWin = now;
      c.voiceCount = 0;
    }
    if (++c.voiceCount > 45) return; // normal cadence is ~24 packets/sec
    const bytes = data instanceof Uint8Array
      ? data
      : ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
    const out = wrapServerVoice(bytes, c.player.id);
    if (!out) return;
    for (const [sock, cl] of this.clients) {
      if (cl.player && sock !== ws) try { sock.send(out); } catch { /* closing */ }
    }
  }

  // Admin console. Only someone who knows the ADMIN_KEY secret (set on the
  // Worker in Cloudflare) can run commands; everyone else gets a polite no.
  async admin(ws, c, msg) {
    const reply = (ok, lines, extra = {}) => ws.send(JSON.stringify({ t: 'admin', ok, lines, ...extra }));
    const secret = this.env.ADMIN_KEY;
    if (!secret) return reply(false, ['Admin is not set up on this server (no ADMIN_KEY secret).']);
    if (c.adminFails >= MAX_ADMIN_FAILS) return reply(false, ['Too many wrong passwords. Reconnect to try again.']);
    if (typeof msg.key !== 'string' || !(await sameSecret(msg.key, secret))) {
      c.adminFails++;
      return reply(false, ['Not authorized. Type: login <password>'], { auth: false });
    }
    if (msg.login) return reply(true, ['Logged in as admin. Type help for commands.'], { auth: true });
    const res = runAdmin(this.game, this.adminHost(), c.player, String(msg.line ?? '').slice(0, 200));
    reply(res.ok, res.lines, { auth: true });
  }

  adminHost() {
    return {
      maps: MAPS,
      botCount: () => this.brains.size,
      setBots: (n) => {
        this.botTarget = Math.max(0, Math.min(MAX_BOTS, n));
        this.fillBots();
        this.syncRegistry();
        return this.brains.size;
      },
      setDifficulty: (d) => {
        this.difficulty = d;
        for (const b of this.brains.values()) b.setDifficulty(d);
      },
      changeMap: (id) => {
        const g = this.game;
        g.setMap(MAPS[id]);
        for (const [pid, b] of this.brains) { b.dispose(); this.brains.set(pid, new BotBrain(g, g.getPlayer(pid), null, this.difficulty)); }
        this.history.clear();
        g.restartMatch();
        const msg = JSON.stringify({ t: 'map', map: id });
        for (const [ws, c] of this.clients) if (c.player) try { ws.send(msg); } catch { /* closed */ }
        this.syncRegistry();
      },
    };
  }

  webSocketClose(ws) { this.drop(ws); }
  webSocketError(ws) { this.drop(ws); }

  drop(ws) {
    const c = this.clients.get(ws);
    this.clients.delete(ws);
    if (c?.player) this.game.removePlayer(c.player.id);
    this.fillBots();
    if (!this.humans()) {
      this.stop();
      if (this.meta?.custom && !this.meta.closed) {
        this.ctx.waitUntil(this.shutdown());
        return;
      }
    }
    this.syncRegistry();
  }

  // Keep the room at BOT_FILL players (bots leave as humans join), or at the
  // bot count an admin / custom room set. An empty public room forgets the admin's count.
  fillBots() {
    const humans = this.humans();
    if (!humans && !this.meta?.custom) this.botTarget = null;
    const want = !humans ? 0 : this.botTarget ?? Math.max(0, BOT_FILL - humans);
    while (this.brains.size > want) {
      const id = [...this.brains.keys()].pop();
      this.brains.get(id)?.dispose();
      this.brains.delete(id);
      this.game.removePlayer(id);
    }
    while (this.brains.size < want) {
      const used = new Set(this.game.players.map((p) => p.name));
      let name = BOT_NAMES.find((n) => !used.has(n));
      for (let i = 2; !name; i++) name = BOT_NAMES.map((n) => `${n} ${i}`).find((n) => !used.has(n));
      const p = this.game.addPlayer({ name, isBot: true });
      this.brains.set(p.id, new BotBrain(this.game, p, null, this.difficulty));
    }
  }

  start() {
    if (this.loop) return;
    this.last = Date.now();
    this.acc = 0;
    // Workers timers are coarse, so each wakeup runs however many 120 Hz ticks
    // are due. The interval also keeps the object awake while people play.
    this.loop = setInterval(() => this.step(), LOOP_MS);
  }

  stop() {
    clearInterval(this.loop);
    this.loop = null;
  }

  step() {
    const now = Date.now();
    this.acc += (now - this.last) / 1000;
    this.last = now;
    let n = 0;
    while (this.acc >= TICK_DT && n++ < 16) {
      this.acc -= TICK_DT;
      this.tick();
    }
    if (this.acc > TICK_DT) this.acc = 0; // overloaded: drop time rather than spiral
  }

  tick() {
    const g = this.game;
    const nextTime = g.time + TICK_DT;
    const cmds = new Map();
    for (const c of this.clients.values()) {
      if (!c.player) continue;
      cmds.set(c.player.id, nextStepsForClient(c, nextTime));
    }
    for (const [id, b] of this.brains) cmds.set(id, b.think(TICK_DT));
    g.tick(cmds);
    this.history.record(g);

    this.pendingEvents ??= [];
    for (const e of g.drainEvents()) this.pendingEvents.push(e);
    if (g.tickCount % SNAP_EVERY === 0) this.broadcast();
  }

  broadcast() {
    const g = this.game;
    const players = g.players.map(packOther);
    const match = g.matchInfo();
    const drops = packDrops(g.drops);
    const nades = packNades(g.nades);
    const smokes = packSmokes(g.smokes);
    const obj = g.objectiveInfo();
    const events = this.pendingEvents;
    this.pendingEvents = [];
    for (const [ws, c] of this.clients) {
      if (!c.player) continue;
      try {
        ws.send(JSON.stringify({
          t: 'snap', time: g.time, ack: c.ack, ackTime: c.cmdTime ?? g.time,
          me: packOwn(c.player), players, events, match, drops, nades, smokes, obj,
        }));
      } catch { /* closed; webSocketClose cleans up */ }
    }
  }

  // ---------- Lag compensation ----------

  // Move everyone except the shooter back to where the shooter saw them, and
  // return a function that puts them back.
  rewind(shooter) {
    const c = [...this.clients.values()].find((x) => x.player === shooter);
    if (!c) return null;
    return this.history.rewind(shooter, c.viewTime);
  }
}

// Compare a password with the secret without leaking how much of it matched.
async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))));
  return crypto.subtle.timingSafeEqual ? crypto.subtle.timingSafeEqual(x, y) : equalBytes(new Uint8Array(x), new Uint8Array(y));
}
function equalBytes(x, y) {
  let d = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
