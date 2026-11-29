import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSharedStateTransactionStore, type SharedStateSnapshot } from '../src/sharedStateTransactions.js';
import { createSharedStateRuntime } from '../src/sharedStateRuntime.js';
import { createPreparedDungeonEncounter } from '../src/dungeonEncounterPreparation.js';
import type { DungeonRequestResultEvent } from '../src/dungeonRequestResultPreparation.js';
import { createDungeonRunRecord, type DungeonRunStore } from '../src/dungeonRunState.js';
import { commitPreparedDungeonRunLifecycle } from '../src/dungeonRunLifecycleRuntime.js';

const day = '2026-11-29';
function readJson(file: string) { return JSON.parse(readFileSync(file, 'utf8')); }
function readJsonOrEmpty(file: string) { return existsSync(file) ? readJson(file) : {}; }

function fixture() {
  const run = createDungeonRunRecord({
    runId: 'run_lifecycle', requestId: 'request_lifecycle', dungeonId: 'dungeon_40',
    groupId: 'group_1', leaderId: 'p1',
    participants: [
      { playerId: 'p1', health: 100, maxHealth: 100 },
      { playerId: 'p2', health: 80, maxHealth: 100 },
    ],
    bossId: 'boss_40', bossHealth: 100, seed: 'request_lifecycle', now: 100,
  });
  const report1 = { mode: 'Подземелье', rounds: 2, result: 'win', playerId: 'p1' };
  const report2 = { mode: 'Подземелье', rounds: 2, result: 'win', playerId: 'p2' };
  const text1 = 'ПОДЗЕМЕЛЬЕ ПРОЙДЕНО: Тест.';
  const text2 = 'ПОДЗЕМЕЛЬЕ ПРОЙДЕНО: Тест.';
  const event = (playerId: string, report: Record<string, unknown>, resultText: string): DungeonRequestResultEvent => {
    const eventId = `dungeon:run_lifecycle:${playerId}:combatResult`;
    return {
      eventId, runId: 'run_lifecycle', playerId, messageType: 'combatResult',
      payload: { eventId, requestId: 'request_lifecycle', report, text: resultText },
    };
  };
  const players = {
    p1: { id: 'p1', health: 100, maxHealth: 100, gold: 100, battles: 0, quests: JSON.stringify({ dungeonDay: day, dungeonRuns: 0 }) },
    p2: { id: 'p2', health: 80, maxHealth: 100, gold: 200, battles: 0, quests: JSON.stringify({ dungeonDay: day, dungeonRuns: 0 }) },
    unrelated: { id: 'unrelated', health: 55, gold: 999, battles: 7, quests: '{}' },
  };
  const encounter = createPreparedDungeonEncounter({
    version: 1, runId: run.runId, requestId: run.requestId, dungeonId: run.dungeonId,
    bossId: run.encounter.bossId, preparedAt: 110, participantIds: ['p1', 'p2'],
    combat: { rounds: 2, incoming: [20, 10], win: true, damageByParticipant: [60, 40] },
    drops: [],
    participants: {
      p1: { playerId: 'p1', hpBefore: 100, hpAfter: 80, incomingDamage: 20, outgoingDamage: 60, xp: 100, gold: 20, lootIds: [], report: report1, resultText: text1 },
      p2: { playerId: 'p2', hpBefore: 80, hpAfter: 70, incomingDamage: 10, outgoingDamage: 40, xp: 100, gold: 20, lootIds: [], report: report2, resultText: text2 },
    },
    playerSnapshots: {
      p1: { ...players.p1, health: 80, gold: 120, battles: 1, quests: JSON.stringify({ dungeonDay: day, dungeonRuns: 1 }) },
      p2: { ...players.p2, health: 70, gold: 220, battles: 1, quests: JSON.stringify({ dungeonDay: day, dungeonRuns: 1 }) },
    },
    outboxEvents: [event('p1', report1, text1), event('p2', report2, text2)],
  });
  return { run, players, encounter };
}

function createRuntime(dataDir: string, crashAt?: number) {
  const files = {
    players: join(dataDir, 'players.json'),
    dungeonRuns: join(dataDir, 'dungeon_runs.json'),
    dungeonOutbox: join(dataDir, 'dungeon_outbox.json'),
  };
  const store = createSharedStateTransactionStore({ dataDir, files });
  const base = createSharedStateRuntime({
    shared: store, auction: { recover: () => false }, clans: { recover: () => false },
  });
  let calls = 0;
  const runtime = {
    transactWithRecovery<T>(prepare: (recovery: { recovered: boolean; playersRecovered: boolean }) => {
      files: SharedStateSnapshot; result: T; skipWrite?: boolean;
    }): T {
      calls += 1;
      if (crashAt === calls) throw new Error('simulated process interruption');
      return base.transactWithRecovery(prepare);
    },
  };
  return { runtime, files, store, calls: () => calls };
}

test('prepared dungeon lifecycle commits entry, each round, full player store, and terminal outbox', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'misty-dungeon-lifecycle-'));
  try {
    const { run, players, encounter } = fixture();
    const { runtime, files } = createRuntime(dataDir);
    const result = commitPreparedDungeonRunLifecycle({
      runtime, run, players, runs: {}, day, encounter, outbox: {}, now: 120,
    });
    assert.equal(result.alreadyStarted, false);
    assert.equal(result.roundsCommitted, 2);
    assert.equal(result.alreadyFinalized, false);
    assert.equal(result.run.status, 'completed');
    assert.equal(result.run.roundIndex, 2);
    assert.equal(result.players.p1.gold, 120);
    assert.equal(result.players.p2.gold, 220);
    assert.deepEqual(result.players.unrelated, players.unrelated);
    assert.equal(JSON.parse(String(result.players.p1.quests)).dungeonRuns, 1);
    assert.equal(result.players.p1.battles, 1);
    assert.equal(Object.keys(result.outbox).length, 2);
    assert.equal(readJson(files.dungeonRuns).run_lifecycle.status, 'completed');
    assert.equal(readJson(files.players).unrelated.gold, 999);
    assert.equal(Object.keys(readJson(files.dungeonOutbox)).length, 2);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('interrupted lifecycle resumes from the durable round without charging entry twice', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'misty-dungeon-lifecycle-resume-'));
  try {
    const { run, players, encounter } = fixture();
    const first = createRuntime(dataDir, 3);
    const progress: Array<{ roundIndex: number; p1Health: unknown; p1Battles: unknown }> = [];
    assert.throws(() => commitPreparedDungeonRunLifecycle({
      runtime: first.runtime, run, players, runs: {}, day, encounter, outbox: {}, now: 120,
      onProgress: (current, snapshots) => progress.push({
        roundIndex: current.roundIndex,
        p1Health: snapshots.p1?.health,
        p1Battles: snapshots.p1?.battles,
      }),
    }), /simulated process interruption/);
    assert.deepEqual(progress, [
      { roundIndex: 0, p1Health: 100, p1Battles: 1 },
      { roundIndex: 1, p1Health: 90, p1Battles: 1 },
    ]);
    const durableRuns = readJson(first.files.dungeonRuns) as DungeonRunStore;
    const durablePlayers = readJson(first.files.players);
    assert.equal(durableRuns.run_lifecycle.status, 'active');
    assert.equal(durableRuns.run_lifecycle.roundIndex, 1);
    assert.equal(durablePlayers.p1.battles, 1);
    assert.equal(JSON.parse(durablePlayers.p1.quests).dungeonRuns, 1);
    assert.equal(existsSync(first.store.journalFile), false);

    const resumed = createRuntime(dataDir);
    const result = commitPreparedDungeonRunLifecycle({
      runtime: resumed.runtime,
      run: durableRuns.run_lifecycle,
      players: durablePlayers,
      runs: durableRuns,
      day,
      encounter,
      outbox: readJsonOrEmpty(first.files.dungeonOutbox),
      now: 130,
    });
    assert.equal(result.alreadyStarted, true);
    assert.equal(result.roundsCommitted, 1);
    assert.equal(result.run.status, 'completed');
    assert.equal(result.run.roundIndex, 2);
    assert.equal(result.players.p1.battles, 1);
    assert.equal(JSON.parse(String(result.players.p1.quests)).dungeonRuns, 1);
    assert.equal(result.players.p1.gold, 120);
    assert.equal(result.players.unrelated.gold, 999);
    assert.equal(Object.keys(result.outbox).length, 2);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test('offline group participant resumes from durable HP snapshot without duplicate entry charges', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'misty-dungeon-offline-member-'));
  try {
    const { run, players, encounter } = fixture();
    const interrupted = createRuntime(dataDir, 3);
    assert.throws(() => commitPreparedDungeonRunLifecycle({
      runtime: interrupted.runtime,
      run,
      players,
      runs: {},
      day,
      encounter,
      outbox: {},
      now: 120,
    }), /simulated process interruption/);

    const durableRuns = readJson(interrupted.files.dungeonRuns) as DungeonRunStore;
    const durablePlayers = readJson(interrupted.files.players);
    assert.equal(durableRuns.run_lifecycle.status, 'active');
    assert.equal(durableRuns.run_lifecycle.roundIndex, 1);
    assert.equal(durablePlayers.p2.health, durableRuns.run_lifecycle.participants.p2.health);
    assert.equal(durablePlayers.p2.battles, 1);
    assert.equal(JSON.parse(durablePlayers.p2.quests).dungeonRuns, 1);

    // p2 is deliberately absent from any live-room map: only their durable
    // player snapshot is available while the leader resumes the frozen party run.
    const resumed = createRuntime(dataDir);
    const result = commitPreparedDungeonRunLifecycle({
      runtime: resumed.runtime,
      run: durableRuns.run_lifecycle,
      players: durablePlayers,
      runs: durableRuns,
      day,
      encounter,
      outbox: readJsonOrEmpty(interrupted.files.dungeonOutbox),
      now: 130,
    });

    assert.equal(result.run.status, 'completed');
    assert.equal(result.players.p2.health, encounter.participants.p2.hpAfter);
    assert.equal(result.players.p2.gold, encounter.playerSnapshots.p2.gold);
    assert.equal(result.players.p2.battles, 1, 'offline participant entry is not charged twice');
    assert.equal(JSON.parse(String(result.players.p2.quests)).dungeonRuns, 1);
    assert.equal(result.players.unrelated.gold, players.unrelated.gold);
    assert.equal(Object.keys(result.outbox).length, 2, 'the result remains claimable for both party members');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
