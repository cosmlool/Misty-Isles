import { Player } from './PlayerSchema.js';
import { applyPlayerSave } from './playerSaves.js';

/**
 * Creates an isolated Player instance for dungeon encounter preparation.
 * Schema fields are copied through the persisted JSON contract; server-only
 * cooldowns and legacy coordinates are copied explicitly because they are not
 * part of Colyseus synchronized JSON. Mutating the result never mutates the
 * online Player instance.
 */
export function createDetachedDungeonPlayer(source: Player): Player {
  if (!(source instanceof Player) || !source.id) {
    throw new Error('A valid online player is required for detached dungeon preparation.');
  }
  const detached = new Player();
  applyPlayerSave(detached as unknown as Record<string, unknown>, source.toJSON());
  detached.lastDailyAt = source.lastDailyAt;
  detached.lastMineAt = source.lastMineAt;
  detached.lastWorkAt = source.lastWorkAt;
  detached.x = source.x;
  detached.y = source.y;
  return detached;
}
