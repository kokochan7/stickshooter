// Static collision world made of axis-aligned boxes. Pure data + math, no
// rendering, so the same code can run on a server.

// How each surface treats bullets (CS 1.6 FireBullets3 texture types).
// powerMul scales the bullet's penetration power, damageMul scales damage after
// passing through.
export const MATERIALS = {
  concrete: { powerMul: 0.25, damageMul: 0.5 },
  wood: { powerMul: 1.0, damageMul: 0.6 },
  metal: { powerMul: 0.15, damageMul: 0.2 },
  grate: { powerMul: 0.5, damageMul: 0.4 },
  tile: { powerMul: 0.65, damageMul: 0.2 },
  foliage: { powerMul: 4, damageMul: 0.9 }, // pine and palm leaves
};

const EPS = 1e-4;
const GRID_CELL = 4;
const GRID_INV = 1 / GRID_CELL;

export class World {
  constructor(boxes) {
    // box: { min: [x,y,z], max: [x,y,z], material, color, render }
    this.boxes = boxes.map((b, i) => ({ ...b, id: i }));
    this.large = [];
    this.grid = null;
    this._stamp = new Uint32Array(this.boxes.length);
    this._mark = 0;
    this._buildGrid();
  }

  _buildGrid() {
    const boxes = this.boxes;
    if (boxes.length < 12) { this.large = boxes; return; }
    // Huge slabs (e.g. a 1000 m test floor) stay in `large` so they don't
    // bloat the grid bounds or flood every cell.
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    const regular = [];
    for (const b of boxes) {
      const sx = b.max[0] - b.min[0], sz = b.max[2] - b.min[2];
      if (sx > 120 || sz > 120 || sx * sz > 2500) {
        this.large.push(b);
      } else {
        regular.push(b);
        if (b.min[0] < minX) minX = b.min[0];
        if (b.min[2] < minZ) minZ = b.min[2];
        if (b.max[0] > maxX) maxX = b.max[0];
        if (b.max[2] > maxZ) maxZ = b.max[2];
      }
    }
    if (!regular.length) return;
    minX -= GRID_CELL; minZ -= GRID_CELL;
    maxX += GRID_CELL; maxZ += GRID_CELL;
    const w = Math.max(1, Math.ceil((maxX - minX) * GRID_INV));
    const h = Math.max(1, Math.ceil((maxZ - minZ) * GRID_INV));
    if (w * h > 65536) { this.large = boxes; return; }
    const cells = new Array(w * h);
    for (const b of regular) {
      const i0 = Math.max(0, Math.floor((b.min[0] - minX) * GRID_INV));
      const i1 = Math.min(w - 1, Math.floor((b.max[0] - minX) * GRID_INV));
      const j0 = Math.max(0, Math.floor((b.min[2] - minZ) * GRID_INV));
      const j1 = Math.min(h - 1, Math.floor((b.max[2] - minZ) * GRID_INV));
      for (let j = j0; j <= j1; j++) {
        const row = j * w;
        for (let i = i0; i <= i1; i++) {
          const k = row + i;
          if (!cells[k]) cells[k] = [b];
          else cells[k].push(b);
        }
      }
    }
    this.grid = { minX, minZ, maxX: minX + w * GRID_CELL, maxZ: minZ + h * GRID_CELL, w, h, cells };
  }

  _nextMark() {
    if (++this._mark >= 0x7fffffff) { this._stamp.fill(0); this._mark = 1; }
    return this._mark;
  }

  // Any box overlapping the AABB [min, max]?
  overlaps(minX, minY, minZ, maxX, maxY, maxZ) {
    for (let idx = 0; idx < this.large.length; idx++) {
      const b = this.large[idx];
      if (minX < b.max[0] - EPS && maxX > b.min[0] + EPS &&
          minY < b.max[1] - EPS && maxY > b.min[1] + EPS &&
          minZ < b.max[2] - EPS && maxZ > b.min[2] + EPS) return b;
    }
    const g = this.grid;
    if (!g || maxX < g.minX || minX > g.maxX || maxZ < g.minZ || minZ > g.maxZ) return null;
    const i0 = Math.max(0, Math.floor((minX - g.minX) * GRID_INV));
    const i1 = Math.min(g.w - 1, Math.floor((maxX - g.minX) * GRID_INV));
    const j0 = Math.max(0, Math.floor((minZ - g.minZ) * GRID_INV));
    const j1 = Math.min(g.h - 1, Math.floor((maxZ - g.minZ) * GRID_INV));
    const cells = g.cells, w = g.w;
    if (i0 === i1 && j0 === j1) {
      const list = cells[j0 * w + i0];
      if (list) for (let m = 0; m < list.length; m++) {
        const b = list[m];
        if (minX < b.max[0] - EPS && maxX > b.min[0] + EPS &&
            minY < b.max[1] - EPS && maxY > b.min[1] + EPS &&
            minZ < b.max[2] - EPS && maxZ > b.min[2] + EPS) return b;
      }
      return null;
    }
    const stamp = this._stamp, mark = this._nextMark();
    for (let j = j0; j <= j1; j++) {
      const row = j * w;
      for (let i = i0; i <= i1; i++) {
        const list = cells[row + i];
        if (!list) continue;
        for (let m = 0; m < list.length; m++) {
          const b = list[m];
          if (stamp[b.id] === mark) continue;
          stamp[b.id] = mark;
          if (minX < b.max[0] - EPS && maxX > b.min[0] + EPS &&
              minY < b.max[1] - EPS && maxY > b.min[1] + EPS &&
              minZ < b.max[2] - EPS && maxZ > b.min[2] + EPS) return b;
        }
      }
    }
    return null;
  }

  // All boxes overlapping the AABB.
  overlapping(minX, minY, minZ, maxX, maxY, maxZ, out = []) {
    out.length = 0;
    for (let idx = 0; idx < this.large.length; idx++) {
      const b = this.large[idx];
      if (minX < b.max[0] - EPS && maxX > b.min[0] + EPS &&
          minY < b.max[1] - EPS && maxY > b.min[1] + EPS &&
          minZ < b.max[2] - EPS && maxZ > b.min[2] + EPS) out.push(b);
    }
    const g = this.grid;
    if (!g || maxX < g.minX || minX > g.maxX || maxZ < g.minZ || minZ > g.maxZ) return out;
    const i0 = Math.max(0, Math.floor((minX - g.minX) * GRID_INV));
    const i1 = Math.min(g.w - 1, Math.floor((maxX - g.minX) * GRID_INV));
    const j0 = Math.max(0, Math.floor((minZ - g.minZ) * GRID_INV));
    const j1 = Math.min(g.h - 1, Math.floor((maxZ - g.minZ) * GRID_INV));
    const cells = g.cells, w = g.w;
    if (i0 === i1 && j0 === j1) {
      const list = cells[j0 * w + i0];
      if (list) for (let m = 0; m < list.length; m++) {
        const b = list[m];
        if (minX < b.max[0] - EPS && maxX > b.min[0] + EPS &&
            minY < b.max[1] - EPS && maxY > b.min[1] + EPS &&
            minZ < b.max[2] - EPS && maxZ > b.min[2] + EPS) out.push(b);
      }
      return out;
    }
    const stamp = this._stamp, mark = this._nextMark();
    for (let j = j0; j <= j1; j++) {
      const row = j * w;
      for (let i = i0; i <= i1; i++) {
        const list = cells[row + i];
        if (!list) continue;
        for (let m = 0; m < list.length; m++) {
          const b = list[m];
          if (stamp[b.id] === mark) continue;
          stamp[b.id] = mark;
          if (minX < b.max[0] - EPS && maxX > b.min[0] + EPS &&
              minY < b.max[1] - EPS && maxY > b.min[1] + EPS &&
              minZ < b.max[2] - EPS && maxZ > b.min[2] + EPS) out.push(b);
        }
      }
    }
    return out;
  }

  pointInside(x, y, z) {
    const out = [];
    for (let idx = 0; idx < this.large.length; idx++) {
      const b = this.large[idx];
      if (x > b.min[0] && x < b.max[0] && y > b.min[1] && y < b.max[1] && z > b.min[2] && z < b.max[2]) out.push(b);
    }
    const g = this.grid;
    if (!g || x < g.minX || x > g.maxX || z < g.minZ || z > g.maxZ) return out;
    const i = Math.max(0, Math.min(g.w - 1, Math.floor((x - g.minX) * GRID_INV)));
    const j = Math.max(0, Math.min(g.h - 1, Math.floor((z - g.minZ) * GRID_INV)));
    const list = g.cells[j * g.w + i];
    if (list) for (let m = 0; m < list.length; m++) {
      const b = list[m];
      if (x > b.min[0] && x < b.max[0] && y > b.min[1] && y < b.max[1] && z > b.min[2] && z < b.max[2]) out.push(b);
    }
    return out;
  }

  // Nearest box hit along a ray. Returns { t, tExit, box, normal } or null.
  raycast(ox, oy, oz, dx, dy, dz, maxDist, ignore = null) {
    let best = null, bestT = maxDist;
    for (let idx = 0; idx < this.large.length; idx++) {
      const b = this.large[idx];
      if (b === ignore) continue;
      const h = rayBox(ox, oy, oz, dx, dy, dz, b.min, b.max);
      if (h && h.tEnter >= 0 && h.tEnter <= bestT && (!best || h.tEnter < bestT)) {
        bestT = h.tEnter;
        best = { t: h.tEnter, tExit: h.tExit, box: b, normal: h.normal };
      }
    }
    const g = this.grid;
    if (!g) return best;
    const clip = clipRayXZ(ox, oz, dx, dz, bestT, g.minX, g.minZ, g.maxX, g.maxZ);
    if (!clip) return best;
    let t = clip[0];
    const tEnd = clip[1];
    const sx = ox + dx * t, sz = oz + dz * t;
    let i = Math.max(0, Math.min(g.w - 1, Math.floor((sx - g.minX) * GRID_INV)));
    let j = Math.max(0, Math.min(g.h - 1, Math.floor((sz - g.minZ) * GRID_INV)));
    const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
    const tDeltaX = stepX ? Math.abs(GRID_CELL / dx) : Infinity;
    const tDeltaZ = stepZ ? Math.abs(GRID_CELL / dz) : Infinity;
    let tMaxX = stepX ? t + ((g.minX + (i + (stepX > 0 ? 1 : 0)) * GRID_CELL) - sx) / dx : Infinity;
    let tMaxZ = stepZ ? t + ((g.minZ + (j + (stepZ > 0 ? 1 : 0)) * GRID_CELL) - sz) / dz : Infinity;
    const cells = g.cells, w = g.w, h = g.h;
    const stamp = this._stamp, mark = this._nextMark();
    for (;;) {
      const list = cells[j * w + i];
      if (list) {
        for (let m = 0; m < list.length; m++) {
          const b = list[m];
          if (b === ignore || stamp[b.id] === mark) continue;
          stamp[b.id] = mark;
          const hit = rayBox(ox, oy, oz, dx, dy, dz, b.min, b.max);
          if (hit && hit.tEnter >= 0 && hit.tEnter <= bestT && (!best || hit.tEnter < bestT)) {
            bestT = hit.tEnter;
            best = { t: hit.tEnter, tExit: hit.tExit, box: b, normal: hit.normal };
          }
        }
      }
      if (tMaxX < tMaxZ) {
        if (tMaxX > tEnd || tMaxX > bestT) break;
        i += stepX;
        if (i < 0 || i >= w) break;
        tMaxX += tDeltaX;
      } else {
        if (tMaxZ > tEnd || tMaxZ > bestT) break;
        j += stepZ;
        if (j < 0 || j >= h) break;
        tMaxZ += tDeltaZ;
      }
    }
    return best;
  }

  // Starting at a point just inside solid, walk along the ray until we are out
  // of every box (handles walls built from several touching boxes).
  // Returns the distance travelled through solid.
  solidThickness(ox, oy, oz, dx, dy, dz, tStart, maxThickness) {
    let t = tStart;
    for (let iter = 0; iter < 8; iter++) {
      const px = ox + dx * (t + EPS * 10), py = oy + dy * (t + EPS * 10), pz = oz + dz * (t + EPS * 10);
      const inside = this.pointInside(px, py, pz);
      if (inside.length === 0) return t - tStart;
      let exit = t;
      for (const b of inside) {
        const h = rayBox(ox, oy, oz, dx, dy, dz, b.min, b.max);
        if (h && h.tExit > exit) exit = h.tExit;
      }
      if (exit <= t + EPS) return t - tStart;
      t = exit;
      if (t - tStart > maxThickness) return Infinity;
    }
    return t - tStart;
  }

  // Fast zero-allocation early-exit line-of-sight check between two points.
  visible(ax, ay, az, bx, by, bz) {
    const vx = bx - ax, vy = by - ay, vz = bz - az;
    const len = Math.hypot(vx, vy, vz);
    if (len < 1e-6) return true;
    const invLen = 1 / len;
    const dx = vx * invLen, dy = vy * invLen, dz = vz * invLen;
    for (let idx = 0; idx < this.large.length; idx++) {
      const b = this.large[idx];
      if (rayBoxHit(ax, ay, az, dx, dy, dz, len, b.min, b.max)) return false;
    }
    const g = this.grid;
    if (!g) return true;
    const clip = clipRayXZ(ax, az, dx, dz, len, g.minX, g.minZ, g.maxX, g.maxZ);
    if (!clip) return true;
    const t = clip[0], tEnd = clip[1];
    const sx = ax + dx * t, sz = az + dz * t;
    let i = Math.max(0, Math.min(g.w - 1, Math.floor((sx - g.minX) * GRID_INV)));
    let j = Math.max(0, Math.min(g.h - 1, Math.floor((sz - g.minZ) * GRID_INV)));
    const cells = g.cells, w = g.w, h = g.h;
    const ex = ax + dx * tEnd, ez = az + dz * tEnd;
    const ei = Math.max(0, Math.min(w - 1, Math.floor((ex - g.minX) * GRID_INV)));
    const ej = Math.max(0, Math.min(h - 1, Math.floor((ez - g.minZ) * GRID_INV)));
    if (i === ei && j === ej) {
      const list = cells[j * w + i];
      if (list) for (let m = 0; m < list.length; m++) {
        const b = list[m];
        if (rayBoxHit(ax, ay, az, dx, dy, dz, len, b.min, b.max)) return false;
      }
      return true;
    }
    const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
    const tDeltaX = stepX ? Math.abs(GRID_CELL / dx) : Infinity;
    const tDeltaZ = stepZ ? Math.abs(GRID_CELL / dz) : Infinity;
    let tMaxX = stepX ? t + ((g.minX + (i + (stepX > 0 ? 1 : 0)) * GRID_CELL) - sx) / dx : Infinity;
    let tMaxZ = stepZ ? t + ((g.minZ + (j + (stepZ > 0 ? 1 : 0)) * GRID_CELL) - sz) / dz : Infinity;
    const stamp = this._stamp, mark = this._nextMark();
    for (;;) {
      const list = cells[j * w + i];
      if (list) {
        for (let m = 0; m < list.length; m++) {
          const b = list[m];
          if (stamp[b.id] === mark) continue;
          stamp[b.id] = mark;
          if (rayBoxHit(ax, ay, az, dx, dy, dz, len, b.min, b.max)) return false;
        }
      }
      if (tMaxX < tMaxZ) {
        if (tMaxX > tEnd) break;
        i += stepX;
        if (i < 0 || i >= w) break;
        tMaxX += tDeltaX;
      } else {
        if (tMaxZ > tEnd) break;
        j += stepZ;
        if (j < 0 || j >= h) break;
        tMaxZ += tDeltaZ;
      }
    }
    return true;
  }
}

const _clipOut = [0, 0];
function clipRayXZ(ox, oz, dx, dz, maxDist, minX, minZ, maxX, maxZ) {
  let t0 = 0, t1 = maxDist;
  if (Math.abs(dx) < 1e-12) {
    if (ox < minX || ox > maxX) return null;
  } else {
    const inv = 1 / dx;
    let a = (minX - ox) * inv, b = (maxX - ox) * inv;
    if (a > b) { const tmp = a; a = b; b = tmp; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return null;
  }
  if (Math.abs(dz) < 1e-12) {
    if (oz < minZ || oz > maxZ) return null;
  } else {
    const inv = 1 / dz;
    let a = (minZ - oz) * inv, b = (maxZ - oz) * inv;
    if (a > b) { const tmp = a; a = b; b = tmp; }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return null;
  }
  _clipOut[0] = t0; _clipOut[1] = t1;
  return _clipOut;
}

// Fast boolean slab test for World.visible (zero allocations, exact match with rayBox tEnter in [0, maxDist]).
function rayBoxHit(ox, oy, oz, dx, dy, dz, maxDist, min, max) {
  let tmin = -Infinity, tmax = Infinity;
  if (Math.abs(dx) < 1e-12) {
    if (ox < min[0] || ox > max[0]) return false;
  } else {
    const inv = 1 / dx;
    let t1 = (min[0] - ox) * inv, t2 = (max[0] - ox) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }
  if (Math.abs(dy) < 1e-12) {
    if (oy < min[1] || oy > max[1]) return false;
  } else {
    const inv = 1 / dy;
    let t1 = (min[1] - oy) * inv, t2 = (max[1] - oy) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }
  if (Math.abs(dz) < 1e-12) {
    if (oz < min[2] || oz > max[2]) return false;
  } else {
    const inv = 1 / dz;
    let t1 = (min[2] - oz) * inv, t2 = (max[2] - oz) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }
  return tmax >= 0 && tmin >= 0 && tmin <= maxDist;
}

// Unrolled slab test. Returns tEnter/tExit and the entry face normal (zero array allocs on miss).
export function rayBox(ox, oy, oz, dx, dy, dz, min, max) {
  let tmin = -Infinity, tmax = Infinity, axis = -1, sign = 0;
  if (Math.abs(dx) < 1e-12) {
    if (ox < min[0] || ox > max[0]) return null;
  } else {
    const inv = 1 / dx;
    let t1 = (min[0] - ox) * inv, t2 = (max[0] - ox) * inv, s = -1;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; s = 1; }
    if (t1 > tmin) { tmin = t1; axis = 0; sign = s; }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }
  if (Math.abs(dy) < 1e-12) {
    if (oy < min[1] || oy > max[1]) return null;
  } else {
    const inv = 1 / dy;
    let t1 = (min[1] - oy) * inv, t2 = (max[1] - oy) * inv, s = -1;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; s = 1; }
    if (t1 > tmin) { tmin = t1; axis = 1; sign = s; }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }
  if (Math.abs(dz) < 1e-12) {
    if (oz < min[2] || oz > max[2]) return null;
  } else {
    const inv = 1 / dz;
    let t1 = (min[2] - oz) * inv, t2 = (max[2] - oz) * inv, s = -1;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; s = 1; }
    if (t1 > tmin) { tmin = t1; axis = 2; sign = s; }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }
  if (tmax < 0) return null;
  const normal = [0, 0, 0];
  if (axis >= 0) normal[axis] = sign;
  return { tEnter: tmin, tExit: tmax, normal };
}

// The lowest surface at (x, z) a player could stand on: the top of a box
// with headroom above it. Crate tops and roofs sit above the real floor, so
// the lowest one is the floor. null if there's nothing under the spot.
export function floorUnder(world, x, z, headroom = 1.0) {
  const d = 0.01;
  let best = null;
  for (const b of world.overlapping(x - d, -50, z - d, x + d, 50, z + d)) {
    const top = b.max[1];
    if (best !== null && top >= best) continue;
    if (world.overlaps(x - d, top + 0.01, z - d, x + d, top + headroom, z + d)) continue;
    best = top;
  }
  return best;
}

// Where a painted zone (a bomb site, a rescue area) goes: the floor height
// most of the rect stands on, and the cells (cell x cell meters) at that
// height, merged into runs along x: [[x0, z0, x1, z1], ...]. Cells under
// walls or crates, over water or on a raised step are left out, so the paint
// lies on the floor instead of floating over it. label: the middle of the
// biggest open patch of floor near the zone's middle, and how far it's clear
// all round (r, capped at maxR), so the big letter isn't hidden under a crate.
export function zoneFloor(world, rect, cell = 0.5, maxR = 4) {
  const [x0, z0] = rect.min, [x1, z1] = rect.max;
  const nx = Math.max(1, Math.round((x1 - x0) / cell)), nz = Math.max(1, Math.round((z1 - z0) / cell));
  const cw = (x1 - x0) / nx, cd = (z1 - z0) / nz;
  const ys = [];
  const count = new Map();
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const y = floorUnder(world, x0 + (i + 0.5) * cw, z0 + (j + 0.5) * cd);
      ys.push(y);
      if (y === null) continue;
      const k = Math.round(y * 100);
      count.set(k, (count.get(k) ?? 0) + 1);
    }
  }
  let mode = 0, n = -1;
  for (const [k, c] of count) if (c > n) { n = c; mode = k; }
  const y = mode / 100;
  const onFloor = (k) => ys[k] !== null && Math.abs(ys[k] - y) < 0.02;
  const cells = [];
  for (let j = 0; j < nz; j++) {
    let start = -1;
    for (let i = 0; i <= nx; i++) {
      const on = i < nx && onFloor(j * nx + i);
      if (on && start < 0) start = i;
      if (!on && start >= 0) {
        cells.push([x0 + start * cw, z0 + j * cd, x0 + i * cw, z0 + (j + 1) * cd]);
        start = -1;
      }
    }
  }

  // Open floor: painted, with nothing standing on it up to chest height.
  const blocked = [];
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      const x = x0 + (i + 0.5) * cw, z = z0 + (j + 0.5) * cd;
      if (!onFloor(k) || world.overlaps(x - cw / 2, y + 0.02, z - cd / 2, x + cw / 2, y + 1.2, z + cd / 2)) blocked.push([x, z]);
    }
  }
  const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
  let label = { x: cx, z: cz, r: 0 }, best = -Infinity;
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const x = x0 + (i + 0.5) * cw, z = z0 + (j + 0.5) * cd;
      // Clear radius: to the nearest blocked cell or the zone's edge.
      let r = Math.min(maxR, x - x0, x1 - x, z - z0, z1 - z);
      for (const [bx, bz] of blocked) {
        const d = Math.hypot(bx - x, bz - z) - cell * 0.5;
        if (d < r) { r = d; if (r <= 0) break; }
      }
      const score = r - Math.hypot(x - cx, z - cz) * 0.15;
      if (r > 0 && score > best) { best = score; label = { x, z, r }; }
    }
  }
  return { y, cells, label };
}
