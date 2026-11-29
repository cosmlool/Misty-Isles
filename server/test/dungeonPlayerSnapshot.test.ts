import assert from 'node:assert/strict';
import test from 'node:test';
import { Player } from '../src/PlayerSchema.js';
import { createDetachedDungeonPlayer } from '../src/dungeonPlayerSnapshot.js';

test('detached dungeon player preserves persisted and server-only state without aliasing the online player', () => {
  const online = new Player();
  online.id = 'player_detached';
  online.name = 'Путник';
  online.health = 73;
  online.gold = 912;
  online.inventory = JSON.stringify(['ore_1']);
  online.lastDailyAt = 101;
  online.lastMineAt = 202;
  online.lastWorkAt = 303;
  online.x = 12;
  online.y = 34;

  const detached = createDetachedDungeonPlayer(online);
  assert.notEqual(detached, online);
  assert.deepEqual(detached.toJSON(), online.toJSON());
  assert.equal(detached.lastDailyAt, 101);
  assert.equal(detached.lastMineAt, 202);
  assert.equal(detached.lastWorkAt, 303);
  assert.equal(detached.x, 12);
  assert.equal(detached.y, 34);

  detached.health = 1;
  detached.gold = 0;
  detached.inventory = '[]';
  detached.lastMineAt = 999;
  assert.equal(online.health, 73);
  assert.equal(online.gold, 912);
  assert.equal(online.inventory, JSON.stringify(['ore_1']));
  assert.equal(online.lastMineAt, 202);
});

test('detached dungeon player rejects invalid source instances', () => {
  assert.throws(() => createDetachedDungeonPlayer({ id: 'not-a-player' } as Player), /valid online player/);
});
