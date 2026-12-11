/**
 * Deterministic wild-chunk generator.
 *
 * The endless trail is made of square chunks, each its own MapModel (see
 * docs/ARCHITECTURE.md → "Endless wild"). A chunk's content is a pure function
 * of `(worldSeed, cx, cy)`: visit it once, leave, come back a year later and it
 * is exactly the same meadow, pond and trees. Nothing is re-rolled, so the world
 * only ever expands — it never changes underneath the player.
 *
 * Terrain is sampled in *world* coordinates, so the noise (and the meandering
 * trail network) lines up across chunk seams even though every chunk is built as
 * a separate map. The outer two tiles of every chunk are always open walkable
 * ground, so a player can cross any edge and always has a step of room inside.
 *
 * Pure module: no THREE, no DOM, safe to import from Node tests.
 */

/** Side length of one chunk, in tiles. */
export const CHUNK_SIZE = 28;

/** Map-id prefix. Chunk ids look like `wild:0:-1`. */
export const CHUNK_PREFIX = 'wild';

/** Matches a chunk id and captures `cx`, `cy`. */
const CHUNK_ID_RE = new RegExp(`^${CHUNK_PREFIX}:(-?\\d+):(-?\\d+)$`);

/** Walkable characters the generator may use as ground for props/spawn. */
const OPEN_GROUND = new Set(['.', ',', ':', '_', 'f', '"', '=']);

/**
 * Centre column of the trailhead gate in the entry chunk: the ~3-tile-wide
 * opening where the trail from Fernhollow arrives and the way back home. Kept in
 * sync with the north path in src/world/maps/fernhollow.js.
 */
export const TRAILHEAD_X = 16;

/** Region names, chosen per 3×3 group of chunks so a walk feels continuous. */
const REGION_NAMES = Object.freeze([
  'Mistfern Path',
  'Whisperwood',
  'Sunhollow',
  'Cinderfen',
  'Mosswater',
  'Bramble Reach',
  'The Long Meadow',
  'Fernwild',
]);

/** Flavour for the handful of trail signs the generator plants. */
const SIGN_TEXT = Object.freeze([
  ['MISTFERN PATH', 'North: the fern sea. South: the kettle.'],
  ['TRAIL MARKER', 'If you can read this, you are not lost. Probably.'],
  ['A hand-painted sign', 'The wildlings here are shy. Walk softly.'],
  ['OLD TRAIL SIGN', 'Fernhollow is behind you. The rest is ahead.'],
  ['TRAIL MARKER', 'No shops this way. Plenty of sky, though.'],
  ['A weathered sign', 'Whoever painted this did it at sunrise.'],
]);

/** Salt values keep independent noise fields from correlating. */
const SALT = Object.freeze({
  water: 0x9e3779b1,
  forest: 0x51ed270b,
  meadow: 0x2c1b3c6d,
  flower: 0x77e0a11,
  rock: 0x0badf00d,
  bigtree: 0x51b17e,
  stump: 0x2f9a11,
  sign: 0x6e11b1,
  name: 0x7e4a2c,
  signText: 0x1d0c0ffe,
});

/** @param {number} cx @param {number} cy @returns {string} */
export function chunkId(cx, cy) {
  return `${CHUNK_PREFIX}:${cx}:${cy}`;
}

/**
 * Parse a chunk map id.
 * @param {unknown} id
 * @returns {{cx: number, cy: number}|null}
 */
export function parseChunkId(id) {
  if (typeof id !== 'string') return null;
  const m = CHUNK_ID_RE.exec(id);
  if (!m) return null;
  const cx = Number(m[1]);
  const cy = Number(m[2]);
  return Number.isSafeInteger(cx) && Number.isSafeInteger(cy) ? { cx, cy } : null;
}

/** @param {unknown} id @returns {boolean} */
export function isChunkId(id) {
  return parseChunkId(id) !== null;
}

/**
 * Resolve a raw map definition for a chunk id.
 * @param {string} id
 * @param {number} [seed]
 * @returns {any}
 */
export function chunkDefForId(id, seed = 0) {
  const c = parseChunkId(id);
  if (!c) throw new Error(`Not a wild chunk id: "${id}"`);
  return generateChunk(c.cx, c.cy, seed);
}

/** @param {number} seed @returns {number} */
function normaliseSeed(seed) {
  return Number.isFinite(seed) ? Math.trunc(seed) >>> 0 : 0;
}

/** @param {number} n @param {number} m */
function mod(n, m) {
  return ((n % m) + m) % m;
}

/**
 * 32-bit integer hash of a lattice point.
 * @param {number} x @param {number} y @param {number} seed
 * @returns {number} 0…1
 */
function rand01(x, y, seed) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** @param {number} t */
function smooth(t) {
  return t * t * (3 - 2 * t);
}

/**
 * Bilinear value noise.
 * @param {number} x @param {number} y @param {number} seed
 * @returns {number} 0…1
 */
function valueNoise(x, y, seed) {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const u = smooth(x - x0);
  const v = smooth(y - y0);
  const a = rand01(x0, y0, seed);
  const b = rand01(x0 + 1, y0, seed);
  const c = rand01(x0, y0 + 1, seed);
  const d = rand01(x0 + 1, y0 + 1, seed);
  return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
}

/**
 * Fractal value noise (averaged octaves, 0…1).
 * @param {number} x @param {number} y @param {number} seed @param {number} octaves
 * @returns {number} 0…1
 */
function fbm(x, y, seed, octaves = 4) {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += valueNoise(x * freq, y * freq, seed + i * 1013) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}

/**
 * The global, meandering trail network. Sampled in world coordinates so the
 * dirt roads join up exactly at every chunk seam.
 * @param {number} wx @param {number} wy @param {number} seed
 * @returns {{horizontal: boolean, vertical: boolean, any: boolean}}
 */
export function trailAt(wx, wy, seed) {
  const s = normaliseSeed(seed);
  const mid = (CHUNK_SIZE - 1) / 2;
  const phase = ((s % 997) / 997) * Math.PI * 2;
  const lx = mod(wx, CHUNK_SIZE);
  const ly = mod(wy, CHUNK_SIZE);

  const row = mid + Math.sin(wx * 0.17 + phase) * 2.6 + Math.sin(wx * 0.053 - phase * 1.7) * 1.7;
  const col = mid + Math.sin(wy * 0.15 - phase) * 2.6 + Math.sin(wy * 0.061 + phase * 1.3) * 1.7;

  const horizontal = Math.abs(ly - row) <= 0.72;
  const vertical = Math.abs(lx - col) <= 0.72;
  return { horizontal, vertical, any: horizontal || vertical };
}

/** @param {number} cx @param {number} cy @param {number} seed @returns {string} */
export function chunkName(cx, cy, seed) {
  if (cx === 0 && cy === -1) return 'Mistfern Path';
  const s = normaliseSeed(seed);
  const region = `${Math.floor(cx / 3)},${Math.floor(cy / 3)}`;
  const [rx, ry] = region.split(',').map(Number);
  return REGION_NAMES[rand01(rx, ry, s ^ SALT.name) * REGION_NAMES.length | 0] ?? REGION_NAMES[0];
}

/**
 * Generate the raw map definition for one wild chunk. Deterministic for a given
 * `(cx, cy, seed)`.
 * @param {number} cx  chunk column (east)
 * @param {number} cy  chunk row (south)
 * @param {number} [seed]  world seed
 * @returns {any} a map definition accepted by createMapModel()
 */
export function generateChunk(cx, cy, seed = 0) {
  const s = normaliseSeed(seed);
  const size = CHUNK_SIZE;
  /** @type {string[]} */
  const rows = [];

  for (let y = 0; y < size; y++) {
    const wy = cy * size + y;
    let row = '';
    for (let x = 0; x < size; x++) {
      const wx = cx * size + x;
      const edge = Math.min(x, y, size - 1 - x, size - 1 - y);
      const trail = trailAt(wx, wy, s);

      let tile = '.';

      // Water and its sandy shore stay well inside the chunk, away from seams.
      if (edge >= 4) {
        const wet = fbm(wx * 0.085 + 13.7, wy * 0.085 - 6.1, s ^ SALT.water, 4);
        if (wet > 0.62) tile = '~';
        else if (wet > 0.555) tile = '_';
      }

      if (tile !== '~' && tile !== '_' && edge >= 2) {
        const forest = fbm(wx * 0.12 + 3.3, wy * 0.12 + 8.8, s ^ SALT.forest, 4);
        if (forest > 0.615) tile = 'T';
      }

      if (tile === '.' && edge >= 2) {
        const rock = rand01(wx, wy, s ^ SALT.rock);
        if (rock > 0.988) tile = 'R';
      }

      if (tile === '.' && edge >= 2) {
        const meadow = fbm(wx * 0.21 - 5.2, wy * 0.21 + 1.4, s ^ SALT.meadow, 3);
        if (meadow > 0.56) tile = '"';
      }

      if (tile === '.' && edge >= 1) {
        if (rand01(wx, wy, s ^ SALT.flower) > 0.94) tile = 'f';
      }

      // Roads cut through everything. A road that meets water becomes a bridge.
      if (trail.any) tile = tile === '~' ? '=' : ',';

      // The outer two rings are always open walking ground.
      if (edge <= 1) tile = trail.any ? (tile === '=' ? '=' : ',') : '.';

      row += tile;
    }
    rows.push(row);
  }

  const spawn = findSpawn(rows);
  const objects = placeObjects(cx, cy, s, rows);
  // The gate back to Fernhollow lives on the entry chunk's south edge. Pushing
  // south there warps home instead of streaming another chunk.
  const warps =
    cx === 0 && cy === -1
      ? [TRAILHEAD_X - 1, TRAILHEAD_X, TRAILHEAD_X + 1].map((x) => ({
          x,
          y: size - 1,
          to: 'fernhollow',
          tx: x,
          ty: 1,
          facing: 'down',
        }))
      : [];

  return {
    id: chunkId(cx, cy),
    name: chunkName(cx, cy, s),
    kind: 'outdoor',
    music: 'town',
    musicNight: 'town-night',
    chunk: { cx, cy },
    tiles: rows,
    spawn,
    objects,
    npcs: [],
    warps,
    triggers: [],
    scripts: {},
  };
}

/**
 * The first open tile near the middle of the chunk (fallback spawn only — edge
 * crossings pass an explicit tile).
 * @param {string[]} rows
 * @returns {{x:number, y:number, facing:'down'}}
 */
function findSpawn(rows) {
  const size = rows.length;
  const mid = Math.floor(size / 2);
  /** @param {number} x @param {number} y */
  const open = (x, y) => OPEN_GROUND.has(rows[y]?.[x] ?? ' ');
  for (let radius = 0; radius < size; radius++) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const x = mid + dx;
        const y = mid + dy;
        if (x >= 0 && y >= 0 && x < size && y < size && open(x, y)) return { x, y, facing: 'down' };
      }
    }
  }
  return { x: mid, y: mid, facing: 'down' };
}

/**
 * Plant a few deterministic props without ever blocking the trails.
 * @param {number} cx @param {number} cy @param {number} seed
 * @param {string[]} rows
 * @returns {any[]}
 */
function placeObjects(cx, cy, seed, rows) {
  const size = rows.length;
  /** @type {any[]} */
  const objects = [];
  /** @type {Set<string>} */
  const occupied = new Set();
  /** @param {number} x @param {number} y */
  const key = (x, y) => `${x},${y}`;
  /** @param {number} x @param {number} y */
  const isPath = (x, y) => rows[y]?.[x] === ',' || rows[y]?.[x] === ':';
  /** @param {number} x @param {number} y */
  const isOpenGround = (x, y) => OPEN_GROUND.has(rows[y]?.[x] ?? ' ') && !isPath(x, y);

  /** @param {number} x @param {number} y @param {number} w @param {number} h */
  function footprintFree(x, y, w, h) {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) {
        if (occupied.has(key(x + dx, y + dy))) return false;
        if (!isOpenGround(x + dx, y + dy)) return false;
      }
    }
    return true;
  }

  /** @param {number} x @param {number} y @param {number} w @param {number} h */
  function reserve(x, y, w, h) {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) occupied.add(key(x + dx, y + dy));
    }
  }

  // Landmark trees (2×2). Rare, and only on a clear block of meadow.
  for (let y = 2; y < size - 3; y++) {
    for (let x = 2; x < size - 3; x++) {
      const wx = cx * size + x;
      const wy = cy * size + y;
      if (rand01(wx, wy, seed ^ SALT.bigtree) <= 0.996) continue;
      if (!footprintFree(x, y, 2, 2)) continue;
      reserve(x, y, 2, 2);
      objects.push({ type: 'bigtree', id: `bigtree-${x}-${y}`, x, y, w: 2, h: 2 });
    }
  }

  // Stumps.
  for (let y = 2; y < size - 2; y++) {
    for (let x = 2; x < size - 2; x++) {
      const wx = cx * size + x;
      const wy = cy * size + y;
      if (rand01(wx, wy, seed ^ SALT.stump) <= 0.9965) continue;
      if (!footprintFree(x, y, 1, 1)) continue;
      reserve(x, y, 1, 1);
      objects.push({ type: 'stump', id: `stump-${x}-${y}`, x, y });
    }
  }

  // Trail signs, always just beside a road rather than on it.
  for (let y = 2; y < size - 2; y++) {
    for (let x = 2; x < size - 2; x++) {
      const wx = cx * size + x;
      const wy = cy * size + y;
      if (rand01(wx, wy, seed ^ SALT.sign) <= 0.995) continue;
      const besideRoad = isPath(x - 1, y) || isPath(x + 1, y) || isPath(x, y - 1) || isPath(x, y + 1);
      if (!besideRoad || !footprintFree(x, y, 1, 1)) continue;
      reserve(x, y, 1, 1);
      const pick = SIGN_TEXT[(rand01(wx, wy, seed ^ SALT.signText) * SIGN_TEXT.length) | 0] ?? SIGN_TEXT[0];
      objects.push({ type: 'sign', id: `sign-${x}-${y}`, x, y, text: [...pick] });
    }
  }

  return objects;
}
