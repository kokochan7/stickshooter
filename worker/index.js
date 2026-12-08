// Worker entry. Static files (the built game in dist/) are served by the
// assets binding; only /api/* and /ws/* reach this code (see wrangler.jsonc).
export { GameRoom } from './room.js';
import {
  GAME_VERSION, PROTOCOL_VERSION, MAX_HUMANS, REGIONS, REGION_MAP,
  cleanRegion, cleanMap, cleanServerName, publicRoomId, roomRegion, makeCustomRoomId,
} from '../src/net/protocol.js';
import { MAPS, DEFAULT_MAP } from '../src/maps/index.js';
import { cleanWeaponFilter } from '../src/sim/weapons.js';
import { cleanWinLimit } from '../src/sim/constants.js';

const ROOM_ID = /^[a-z0-9-]{1,32}$/;
const LOBBY_ROOM = '__lobby__';
const STARTUP_GRACE_MS = 20_000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function roomStub(env, room) {
  const region = roomRegion(room);
  return env.ROOMS.get(env.ROOMS.idFromName(room), { locationHint: region });
}

function lobbyStub(env) {
  return env.ROOMS.get(env.ROOMS.idFromName(LOBBY_ROOM));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/api/health') return json({ ok: true, version: GAME_VERSION, protocol: PROTOCOL_VERSION });

    // Region latency probe: bounces off a tiny Durable Object pinned to the
    // requested region so the Server Browser can display live per-region ping.
    const pingMatch = path.match(/^\/api\/ping\/([a-z0-9-]+)$/);
    if (pingMatch && request.method === 'GET') {
      const region = pingMatch[1];
      if (!Object.hasOwn(REGION_MAP, region)) return json({ error: 'unknown region' }, 400);
      const stub = env.ROOMS.get(env.ROOMS.idFromName(`__ping__-${region}`), { locationHint: region });
      await stub.ping().catch(() => null);
      return json({ ok: true, region });
    }

    // How many people are in each quick play room for a region, for the menu.
    if (path === '/api/rooms' && request.method === 'GET') {
      const region = cleanRegion(url.searchParams.get('region'));
      const counts = {}, maps = {};
      await Promise.all((['ffa', 'teams', 'gungame']).map(async (mode) => {
        const room = publicRoomId(mode, region);
        const info = await roomStub(env, room).roomInfo().catch(() => null);
        counts[room] = info?.humans ?? 0;
        if (info?.map) maps[room] = info.map;
      }));
      return json({ rooms: counts, maps, region });
    }

    // Server browser: only active player-created servers with real people in them
    // (or freshly created within the short startup grace while the host connects).
    if (path === '/api/servers' && request.method === 'GET') {
      const lobby = lobbyStub(env);
      const listed = await lobby.registryList().catch(() => []);
      const now = Date.now();
      const staleIds = [];
      const servers = (await Promise.all(listed.map(async (entry) => {
        const info = await roomStub(env, entry.id).roomInfo().catch(() => null);
        if (!info || info.closed || !info.custom) {
          staleIds.push(entry.id);
          return null;
        }
        const humans = info.humans ?? 0;
        const createdAt = info.createdAt || entry.createdAt || entry.updatedAt || 0;
        if (humans <= 0 && now - createdAt > STARTUP_GRACE_MS) {
          staleIds.push(entry.id);
          return null;
        }
        return {
          ...entry,
          name: info.name || entry.name,
          region: info.region || entry.region,
          mode: info.mode || entry.mode,
          map: info.map || entry.map,
          weapons: info.weapons || entry.weapons || 'all',
          winLimit: info.winLimit ?? entry.winLimit ?? null,
          humans,
          bots: info.bots ?? entry.bots ?? 0,
          maxHumans: info.maxHumans ?? MAX_HUMANS,
          official: false,
          custom: true,
        };
      }))).filter(Boolean);
      if (staleIds.length) {
        await Promise.all(staleIds.map((id) => lobby.registryRemove(id).catch(() => {})));
      }
      return json({ servers, regions: REGIONS });
    }

    // Create a new custom server in the chosen region.
    if (path === '/api/servers' && request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const region = cleanRegion(body.region);
      const mode = ['ffa', 'teams', 'gungame'].includes(body.mode) ? body.mode : 'ffa';
      const map = cleanMap(body.map, MAPS) ?? DEFAULT_MAP;
      const weapons = mode === 'ffa' ? cleanWeaponFilter(body.weapons) : 'all';
      const winLimit = mode === 'gungame' ? null : cleanWinLimit(body.winLimit, mode, MAPS[map]);
      const name = cleanServerName(body.name);
      const bots = Math.max(0, Math.min(16, Math.round(+body.bots) || 0));
      const unlisted = !!body.unlisted;
      const id = makeCustomRoomId(region, mode, crypto.randomUUID().slice(0, 8));
      const info = await roomStub(env, id).configure({ id, name, region, mode, map, weapons, bots, winLimit, unlisted });
      const server = {
        id,
        name,
        region,
        mode,
        map: info?.map ?? map,
        weapons: info?.weapons ?? weapons,
        winLimit: info?.winLimit ?? winLimit,
        humans: 0,
        bots,
        maxHumans: MAX_HUMANS,
        official: false,
        custom: true,
        unlisted,
      };
      if (!unlisted) await lobbyStub(env).registryUpsert(server).catch(() => {});
      return json({ ok: true, server }, 201);
    }

    if (path === '/api/rooms' && request.method === 'POST') {
      return json({ room: crypto.randomUUID().slice(0, 8) });
    }

    const ws = path.match(/^\/ws\/([^/]+)$/);
    if (ws) {
      const room = decodeURIComponent(ws[1]).toLowerCase();
      if (!ROOM_ID.test(room)) return json({ error: 'bad room id' }, 400);
      if (request.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected websocket' }, 426);
      return roomStub(env, room).fetch(request);
    }

    if (path.startsWith('/api/') || path.startsWith('/ws/')) return json({ error: 'not found' }, 404);
    return env.ASSETS.fetch(request);
  },
};
