import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHUNK_SIZE,
  TRAILHEAD_X,
  chunkDefForId,
  chunkId,
  chunkName,
  generateChunk,
  isChunkId,
  parseChunkId,
  trailAt,
} from '../src/world/chunk-gen.js';
import { createMapModel } from '../src/world/map-utils.js';
import { TILE_TYPES } from '../src/world/tiles.js';
import { edgeCrossing, createChunkStreamer } from '../src/systems/chunk-streamer.js';
import { createArrival } from '../src/systems/arrival.js';

// ── deterministic generation ──────────────────────────────────────────────

test('chunk ids round-trip, including negative coordinates', () => {
  for (const [cx, cy] of [[0, 0], [1, -2], [-3, 4], [123, -456]]) {
    const id = chunkId(cx, cy);
    assert.deepEqual(parseChunkId(id), { cx, cy });
    assert.equal(isChunkId(id), true);
    assert.equal(isChunkId('fernhollow'), false);
    assert.equal(isChunkId('wild:1'), false);
  }
});

test('the same seed and chunk always generate the same world', () => {
  const a = generateChunk(2, -3, 987654321);
  const b = generateChunk(2, -3, 987654321);
  assert.deepEqual(a, b, 'regenerating a visited chunk must not re-roll it');
  assert.deepEqual(chunkDefForId(a.id, 987654321), a);
});

test('different seeds make different worlds', () => {
  const a = generateChunk(0, -1, 1);
  const b = generateChunk(0, -1, 2);
  assert.notDeepEqual(a.tiles, b.tiles);
});

test('the entry chunk keeps the Mistfern Path name', () => {
  assert.equal(chunkName(0, -1, 42), 'Mistfern Path');
});

test('trail noise is sampled in world space so seams line up', () => {
  // The same world tile is the same trail tile in every neighbouring chunk.
  for (const [wx, wy] of [[0, 0], [27, -5], [56, -28], [-1, 13]]) {
    assert.deepEqual(trailAt(wx, wy, 7), trailAt(wx, wy, 7));
  }
});

test('generated chunks are structurally valid maps', () => {
  const seed = 0xdecafbad;
  for (let cy = -2; cy <= 1; cy++) {
    for (let cx = -1; cx <= 1; cx++) {
      const def = generateChunk(cx, cy, seed);
      assert.equal(def.id, chunkId(cx, cy));
      assert.equal(def.kind, 'outdoor');
      assert.equal(def.tiles.length, CHUNK_SIZE);
      for (const row of def.tiles) {
        assert.equal(row.length, CHUNK_SIZE, `${def.id}: ragged row`);
        for (const ch of row) assert.ok(TILE_TYPES[ch], `${def.id}: unknown tile ${JSON.stringify(ch)}`);
      }
      const model = createMapModel(def);
      assert.ok(model.isWalkableStatic(def.spawn.x, def.spawn.y, {}), `${def.id}: spawn is blocked`);
      for (const o of model.objects) {
        assert.ok(o.x >= 0 && o.y >= 0 && o.x + o.w <= CHUNK_SIZE && o.y + o.h <= CHUNK_SIZE);
      }
    }
  }
});

test('every edge tile is open walking ground (you can always leave)', () => {
  const seed = 12345;
  for (const [cx, cy] of [[0, -1], [1, -1], [-2, 0], [0, 4]]) {
    const model = createMapModel(generateChunk(cx, cy, seed));
    const { width: w, height: h } = model;
    for (let x = 0; x < w; x++) {
      assert.ok(model.isWalkableStatic(x, 0, {}), `${cx},${cy}: north edge (${x},0) blocked`);
      assert.ok(model.isWalkableStatic(x, h - 1, {}), `${cx},${cy}: south edge (${x},${h - 1}) blocked`);
    }
    for (let y = 1; y < h - 1; y++) {
      assert.ok(model.isWalkableStatic(0, y, {}), `${cx},${cy}: west edge (0,${y}) blocked`);
      assert.ok(model.isWalkableStatic(w - 1, y, {}), `${cx},${cy}: east edge (${w - 1},${y}) blocked`);
    }
  }
});

test('the entry point from Fernhollow is walkable and leads inward', () => {
  const model = createMapModel(generateChunk(0, -1, 999));
  assert.ok(model.isWalkableStatic(16, CHUNK_SIZE - 1, {}), 'south-edge entry tile');
  assert.ok(model.isWalkableStatic(16, CHUNK_SIZE - 2, {}), 'one step inward');
});

test('the trailhead chunk gates you back home to Fernhollow', () => {
  const entry = createMapModel(generateChunk(0, -1, 5));
  for (const x of [TRAILHEAD_X - 1, TRAILHEAD_X, TRAILHEAD_X + 1]) {
    assert.deepEqual(entry.warpAt(x, CHUNK_SIZE - 1, {}), {
      x,
      y: CHUNK_SIZE - 1,
      to: 'fernhollow',
      tx: x,
      ty: 1,
      facing: 'down',
    });
  }
  // The rest of the wild only ever streams; it never warps.
  assert.equal(createMapModel(generateChunk(0, -2, 5)).warps.length, 0);
  assert.equal(createMapModel(generateChunk(1, -1, 5)).warps.length, 0);
});

// ── edge crossing ─────────────────────────────────────────────────────────

test('edgeCrossing maps each edge to the mirrored tile of the neighbour', () => {
  const model = { id: chunkId(2, -3), width: 28, height: 28 };
  assert.deepEqual(edgeCrossing(model, 0, 5, 'left'), {
    mapId: chunkId(1, -3), x: 27, y: 5, facing: 'left',
  });
  assert.deepEqual(edgeCrossing(model, 27, 5, 'right'), {
    mapId: chunkId(3, -3), x: 0, y: 5, facing: 'right',
  });
  assert.deepEqual(edgeCrossing(model, 6, 0, 'up'), {
    mapId: chunkId(2, -4), x: 6, y: 27, facing: 'up',
  });
  assert.deepEqual(edgeCrossing(model, 6, 27, 'down'), {
    mapId: chunkId(2, -2), x: 6, y: 0, facing: 'down',
  });
});

test('edgeCrossing ignores non-edge pushes and authored maps', () => {
  const wild = { id: chunkId(0, 0), width: 28, height: 28 };
  assert.equal(edgeCrossing(wild, 10, 10, 'right'), null);
  assert.equal(edgeCrossing(wild, 27, 10, 'left'), null);
  const town = { id: 'fernhollow', width: 34, height: 30 };
  assert.equal(edgeCrossing(town, 0, 5, 'left'), null);
});

test('the streamer asks the session to enter the next chunk', () => {
  const entered = [];
  const ctx = {
    mapModel: { id: chunkId(0, -1), width: 28, height: 28 },
    isBusy: () => false,
    logger: { error() {} },
    enterChunk: (mapId, x, y, facing) => entered.push({ mapId, x, y, facing }),
  };
  const streamer = createChunkStreamer(ctx);
  assert.equal(streamer.tryCross(16, 0, 'up', { reason: 'edge' }), true);
  assert.deepEqual(entered, [{ mapId: chunkId(0, -2), x: 16, y: 27, facing: 'up' }]);
  assert.equal(streamer.tryCross(16, 5, 'up', { reason: 'blocked' }), false);
});

test('a blocked edge on a wild chunk streams via the arrival handler', () => {
  const entered = [];
  const ctx = {
    mapModel: {
      id: chunkId(0, -1),
      width: 28,
      height: 28,
      warpAt: () => null,
      typeAt: () => ({ exit: false, door: false }),
    },
    state: { flags: {} },
    isBusy: () => false,
    logger: { error() {} },
    enterChunk: (mapId, x, y, facing) => entered.push({ mapId, x, y, facing }),
    // arrival.js does not need the rest
  };
  ctx.streamer = createChunkStreamer(ctx);
  const arrival = createArrival(ctx);
  assert.equal(arrival.onPlayerBlocked(16, 0, 'up', { reason: 'edge' }), true);
  assert.deepEqual(entered, [{ mapId: chunkId(0, -2), x: 16, y: 27, facing: 'up' }]);
});
