import type { SharedStateSnapshot } from './sharedStateTransactions.js';
import type { DungeonStartPlayerSnapshot } from './dungeonRunStartTransaction.js';
import { commitCommittedDungeonEncounterFinalization } from './dungeonPreparedEncounterFinalizationRuntime.js';
import type { DungeonResultOutbox } from './dungeonRunFinalizationRuntime.js';
import { commitDungeonRunRound } from './dungeonRunRoundRuntime.js';
import { commitDungeonRunStart } from './dungeonRunStartRuntime.js';
import type { PreparedDungeonEncounter } from './dungeonEncounterPreparation.js';
import type { DungeonRunRecord, DungeonRunStore } from './dungeonRunState.js';

type DungeonLifecycleRuntime = {
  transactWithRecovery<T>(prepare: (recovery: { recovered: boolean; playersRecovered: boolean }) => {
    files: SharedStateSnapshot;
    result: T;
    skipWrite?: boolean;
  }): T;
};

export type CommittedDungeonRunLifecycle = {
  run: DungeonRunRecord;
  players: Record<string, Record<string, unknown>>;
  runs: DungeonRunStore;
  outbox: DungeonResultOutbox;
  alreadyStarted: boolean;
  roundsCommitted: number;
  alreadyFinalized: boolean;
};

/**
 * Completes a prepared encounter through separately durable entry, round, and
 * terminal transactions. Re-entering with the persisted active run and full
 * player store is safe: the entry is recognized, committed rounds are skipped,
 * and only unresolved rounds plus terminal finalization are written.
 */
export function commitPreparedDungeonRunLifecycle(input: {
  runtime: DungeonLifecycleRuntime;
  run: DungeonRunRecord;
  players: Record<string, DungeonStartPlayerSnapshot>;
  runs: DungeonRunStore;
  day: string;
  encounter: PreparedDungeonEncounter;
  outbox: DungeonResultOutbox;
  now: number;
  dailyLimit?: number;
  onProgress?: (run: DungeonRunRecord, players: Record<string, Record<string, unknown>>) => void;
}): CommittedDungeonRunLifecycle {
  if (!Number.isFinite(input.now)) throw new Error('Invalid dungeon lifecycle timestamp.');

  const started = commitDungeonRunStart({
    runtime: input.runtime,
    run: input.run,
    players: input.players,
    runs: input.runs,
    day: input.day,
    dailyLimit: input.dailyLimit,
    encounter: input.encounter,
  });

  let run = started.run;
  let runs = started.runs;
  let players: Record<string, Record<string, unknown>> = started.players;
  input.onProgress?.(run, players);
  let roundsCommitted = 0;

  const plan = run.roundPlan;
  if (!plan) throw new Error('Prepared dungeon entry did not persist its round plan.');

  while (run.status === 'active' && run.roundPlan!.nextRoundIndex < run.roundPlan!.totalRounds) {
    const next = commitDungeonRunRound({
      runtime: input.runtime,
      runId: run.runId,
      expectedRoundIndex: run.roundIndex,
      runs,
      players,
      now: Math.max(input.now, run.updatedAt + 1),
    });
    run = next.run;
    runs = { ...runs, [run.runId]: run };
    players = next.players;
    input.onProgress?.(run, players);
    roundsCommitted += 1;
  }

  const finalized = commitCommittedDungeonEncounterFinalization({
    runtime: input.runtime,
    runId: run.runId,
    runs,
    players,
    now: Math.max(input.now, run.updatedAt + 1),
    outbox: input.outbox,
  });

  input.onProgress?.(finalized.run, finalized.players);
  return {
    run: finalized.run,
    players: finalized.players,
    runs: finalized.runs,
    outbox: finalized.outbox,
    alreadyStarted: started.alreadyStarted,
    roundsCommitted,
    alreadyFinalized: finalized.alreadyFinalized,
  };
}
