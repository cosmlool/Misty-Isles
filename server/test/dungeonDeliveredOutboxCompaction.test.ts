import assert from 'node:assert/strict';
import test from 'node:test';
import { createPreparedDungeonEncounter } from '../src/dungeonEncounterPreparation.js';
import { compactMirroredDeliveredDungeonResultEvents } from '../src/dungeonResultOutboxDelivery.js';
import { compactDeliveredDungeonResultOutbox } from '../src/dungeonRunFinalizationRuntime.js';
import { createDungeonRunRecord, finishDungeonRun, validateDungeonRunStore } from '../src/dungeonRunState.js';

function fixture() {
  const event = {
    eventId: 'dungeon:run_1:p1:combatResult',
    runId: 'run_1',
    playerId: 'p1',
    messageType: 'combatResult',
    payload: { eventId: 'dungeon:run_1:p1:combatResult', requestId: 'request_1', text: 'Victory', report: { result: 'win' } },
  };
  const active = createDungeonRunRecord({
    runId: 'run_1', requestId: 'request_1', dungeonId: 'dungeon_1', groupId: 'group_1',
    leaderId: 'p1', participants: [{ playerId: 'p1', health: 100, maxHealth: 100 }],
    bossId: 'boss_1', bossHealth: 10, seed: 'seed_1', now: 10,
  });
  const prepared = createPreparedDungeonEncounter({
    version: 1, runId: 'run_1', requestId: 'request_1', dungeonId: 'dungeon_1',
    bossId: 'boss_1', preparedAt: 11, participantIds: ['p1'],
    combat: { rounds: 1, incoming: [1], win: true, damageByParticipant: [10] },
    drops: [],
    participants: { p1: {
      playerId: 'p1', hpBefore: 100, hpAfter: 99, incomingDamage: 1, outgoingDamage: 10,
      xp: 1, gold: 1, lootIds: [], report: { result: 'win' }, resultText: 'Victory',
    } },
    playerSnapshots: { p1: { id: 'p1', health: 99 } },
    outboxEvents: [event],
  });
  const terminal = { ...finishDungeonRun(active, 'win', 20), preparedEncounter: prepared };
  const runs = validateDungeonRunStore({ run_1: terminal });
  const delivered = { ...event, status: 'delivered' as const, createdAt: 12, deliveredAt: 13 };
  return { event, active, runs, delivered };
}

test('removes only delivered events with an exact immutable mirror in a terminal run', () => {
  const f = fixture();
  const pending = { ...f.event, status: 'pending' as const, createdAt: 12 };
  const unmatched = { ...f.event, eventId: 'dungeon:run_1:p1:unmatched', status: 'delivered' as const, createdAt: 12, deliveredAt: 13 };
  const mismatch = { ...f.delivered, eventId: 'dungeon:run_1:p1:mismatch', payload: { ...f.delivered.payload, eventId: 'dungeon:run_1:p1:mismatch', text: 'Different payload' } };
  const runsWithMismatchMirror = {
    ...f.runs,
    run_1: {
      ...f.runs.run_1,
      preparedEncounter: {
        ...f.runs.run_1.preparedEncounter,
        outboxEvents: [{ ...f.event, payload: { report: f.event.payload.report, text: f.event.payload.text, requestId: f.event.payload.requestId, eventId: f.event.payload.eventId } }, { ...f.event, eventId: mismatch.eventId, payload: { ...f.event.payload, eventId: mismatch.eventId, text: 'Original payload' } }],
      },
    },
  };
  const result = compactMirroredDeliveredDungeonResultEvents({
    outbox: {
      [f.event.eventId]: f.delivered,
      [pending.eventId]: pending,
      [unmatched.eventId]: unmatched,
      [mismatch.eventId]: mismatch,
    },
    runs: runsWithMismatchMirror,
  });
  assert.deepEqual(result.removedEventIds, [f.event.eventId]);
  assert.deepEqual(Object.keys(result.outbox).sort(), [pending.eventId, unmatched.eventId, mismatch.eventId].sort());
});

test('does not compact a matching event while its run is still active', () => {
  const f = fixture();
  const result = compactMirroredDeliveredDungeonResultEvents({
    outbox: { [f.event.eventId]: f.delivered },
    runs: { run_1: { ...f.runs.run_1, status: 'active' } },
  });
  assert.deepEqual(result.removedEventIds, []);
  assert.equal(result.outbox[f.event.eventId].status, 'delivered');
});

test('commits only the compacted outbox through the shared transaction callback', () => {
  const f = fixture();
  const writes: unknown[] = [];
  const runtime = {
    transactWithRecovery<T>(prepare: (recovery: { recovered: boolean; playersRecovered: boolean }) => {
      files: { dungeonOutbox?: Record<string, unknown> };
      result: T;
      skipWrite?: boolean;
    }): T {
      const transaction = prepare({ recovered: false, playersRecovered: false });
      writes.push(transaction.files);
      return transaction.result;
    },
  };
  const result = compactDeliveredDungeonResultOutbox({
    runtime,
    outbox: { [f.event.eventId]: f.delivered },
    runs: f.runs,
  });
  assert.deepEqual(result.removedEventIds, [f.event.eventId]);
  assert.deepEqual(result.outbox, {});
  assert.deepEqual(writes, [{ dungeonOutbox: {} }]);
});

test('refuses compaction when shared state recovery occurred', () => {
  const f = fixture();
  const runtime = {
    transactWithRecovery<T>(prepare: (recovery: { recovered: boolean; playersRecovered: boolean }) => {
      files: { dungeonOutbox?: Record<string, unknown> };
      result: T;
      skipWrite?: boolean;
    }): T {
      return prepare({ recovered: true, playersRecovered: false }).result;
    },
  };
  assert.throws(() => compactDeliveredDungeonResultOutbox({
    runtime,
    outbox: { [f.event.eventId]: f.delivered },
    runs: f.runs,
  }), /state was recovered during dungeon outbox compaction/);
});
