import type { EntityFrame, ReplayChunk, ReplayFrame } from './types';

export const COMPACT_REPLAY_SCHEMA = 'dota2-3d-replay/v2';
// Matches extractor/schema.go; 0 is reserved for unknown.
const kinds = ['', 'H', 'I', 'B', 'C', 'N', 'W', 'K', 'S', 'R'] as const;

type WireEntity = Omit<EntityFrame, 'k'> & { k: number | string };
type WireFrame = Omit<ReplayFrame, 'entities'> & { entities: WireEntity[] };
export type WireReplayChunk = Omit<ReplayChunk, 'frames'> & { frames: WireFrame[] };

/** Normalize in place once, before caching; a v2 chunk never needs its predecessor. */
export function decodeReplayChunk(chunk: WireReplayChunk, schema: string): ReplayChunk {
  if (schema === COMPACT_REPLAY_SCHEMA) {
    const inventories = new Map<number, number[]>();
    for (const frame of chunk.frames) {
      for (const entity of frame.entities) {
        if (typeof entity.k === 'number') entity.k = kinds[entity.k] ?? '';
        if (entity.k !== 'H') continue;
        if (entity.it !== undefined) {
          inventories.set(entity.id, entity.it);
        } else {
          const inventory = inventories.get(entity.id);
          if (inventory !== undefined) entity.it = inventory;
        }
      }
    }
  }
  return chunk as ReplayChunk;
}
