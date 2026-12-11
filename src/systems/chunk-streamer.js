/**
 * Edge streamer: turns "the player pushed off the edge of a wild chunk" into
 * "load the neighbouring chunk, one step further out".
 *
 * Crossing is instant and non-fading, so walking north forever feels like one
 * continuous trail rather than a series of doors. The player keeps their axis
 * position and appears on the mirrored edge tile of the next chunk, facing the
 * same way.
 *
 * Only maps whose id is a wild chunk id (`wild:<cx>:<cy>`, see chunk-gen.js)
 * stream. Town and interior maps keep their authored edges.
 */
import { chunkId, isChunkId, parseChunkId } from '../world/chunk-gen.js';

/**
 * @typedef {object} EdgeTarget
 * @property {string} mapId
 * @property {number} x
 * @property {number} y
 * @property {import('../config.js').Dir} facing
 */

/**
 * Map an edge push to the neighbouring chunk's entry tile.
 *
 * Pure so it can be tested without a session. `x, y` is the player's current
 * (inside-the-map) tile; `dir` is the direction they are pushing.
 *
 * @param {any} model  current MapModel
 * @param {number} x @param {number} y
 * @param {import('../config.js').Dir} dir
 * @returns {EdgeTarget|null}
 */
export function edgeCrossing(model, x, y, dir) {
  if (!model || !isChunkId(model.id)) return null;
  const c = parseChunkId(model.id);
  if (!c) return null;

  const w = model.width;
  const h = model.height;
  let cx = c.cx;
  let cy = c.cy;
  let tx = x;
  let ty = y;

  if (dir === 'left') {
    if (x !== 0) return null;
    cx -= 1;
    tx = w - 1;
  } else if (dir === 'right') {
    if (x !== w - 1) return null;
    cx += 1;
    tx = 0;
  } else if (dir === 'up') {
    if (y !== 0) return null;
    cy -= 1;
    ty = h - 1;
  } else if (dir === 'down') {
    if (y !== h - 1) return null;
    cy += 1;
    ty = 0;
  } else {
    return null;
  }

  return { mapId: chunkId(cx, cy), x: tx, y: ty, facing: dir };
}

/**
 * Create the streamer for a world session.
 * @param {any} ctx  session context (see world-session.js)
 */
export function createChunkStreamer(ctx) {
  return {
    /**
     * React to a blocked free-movement step. Returns true when a chunk load
     * took over (the player controller should stop steering).
     * @param {number} x @param {number} y @param {import('../config.js').Dir} dir
     * @param {{reason?: string|null}} res  canStep result
     * @returns {boolean}
     */
    tryCross(x, y, dir, res) {
      if (res?.reason !== 'edge') return false;
      if (ctx.isBusy()) return false;
      const target = edgeCrossing(ctx.mapModel, x, y, dir);
      if (!target) return false;
      try {
        ctx.enterChunk(target.mapId, target.x, target.y, target.facing);
      } catch (err) {
        ctx.logger?.error?.(`[world] edge crossing to "${target.mapId}" failed`, err);
        return false;
      }
      return true;
    },
  };
}
