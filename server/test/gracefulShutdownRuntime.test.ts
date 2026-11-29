import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, type Room } from 'colyseus.js';
import test from 'node:test';
import { createDungeonRunRecord } from '../src/dungeonRunState.js';
import { seedGuestCredentials, testGuestProof } from './guestAuthTestHelpers.js';

const serverDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const staticDataFiles = ['city_npcs.json', 'equipment_catalog.json', 'forgotten_lands.json'];
const serverSource = readFileSync(join(serverDir, 'src', 'index.ts'), 'utf8');

async function unusedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

function startServer(dataDir: string, port: number, token: string): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir,
    env: { ...process.env, MISTY_DATA_DIR: dataDir, MISTY_PORT: String(port), MISTY_SHUTDOWN_TOKEN: token },
    stdio: 'ignore',
  });
}

async function waitForServer(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('Isolated test server exited during startup.');
    try {
      const response = await fetch(`http://127.0.0.1:${port}/auth/check`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'invalid' }),
      });
      if (response.status === 401) return;
    } catch {}
    await delay(100);
  }
  throw new Error('Isolated test server did not become ready.');
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await Promise.race([
    new Promise<void>(resolve => child.once('exit', () => resolve())),
    delay(timeoutMs).then(() => { throw new Error('Server process did not exit in time.'); }),
  ]);
}

async function stopServer(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  try { await waitForExit(child, 5_000); }
  catch {
    child.kill('SIGKILL');
    await waitForExit(child, 5_000).catch(() => undefined);
  }
}

async function waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await delay(25);
  }
  throw new Error(label + ' timed out.');
}


test('graceful shutdown rejection is handled without an unhandled promise', () => {
  assert.match(serverSource, /gameServer\.gracefullyShutdown\(\)\.catch\(error=>\{/);
  assert.match(serverSource, /shutdownRequested=false;console\.error\('Graceful server shutdown failed; data directory lock remains held:'/);
});

test('local shutdown saves online players, releases the data lock, and blocks a second server', { timeout: 45_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'misty-graceful-shutdown-'));
  const port = await unusedPort();
  const secondPort = await unusedPort();
  const token = 'a'.repeat(64);
  let child: ChildProcess | undefined;
  let second: ChildProcess | undefined;
  let room: Room | undefined;
  try {
    for (const file of staticDataFiles) copyFileSync(join(serverDir, 'data', file), join(dataDir, file));
    child = startServer(dataDir, port, token);
    await waitForServer(port, child);

    const lockFile = join(dataDir, '.misty-server.lock');
    assert.equal(existsSync(lockFile), true, 'the running server must own the data directory lock');

    second = startServer(dataDir, secondPort, 'b'.repeat(64));
    await waitForExit(second, 5_000);
    assert.notEqual(second.exitCode, 0, 'a second server must fail to start against the same data directory');

    const unauthorized = await fetch(`http://127.0.0.1:${port}/internal/shutdown`, {
      method: 'POST', headers: { 'x-misty-shutdown-token': 'wrong-token' },
    });
    assert.equal(unauthorized.status, 404, 'shutdown must reject an invalid token');
    assert.equal((await fetch(`http://127.0.0.1:${port}/auth/check`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'invalid' }),
    })).status, 401, 'invalid shutdown request must leave the server running');

    const guestResponse = await fetch(`http://127.0.0.1:${port}/auth/guest`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(guestResponse.status, 200);
    const guest = await guestResponse.json() as { playerId: string; token: string };
    const client = new Client(`ws://127.0.0.1:${port}`);
    room = await client.joinOrCreate('my_room', { playerId: guest.playerId, sessionToken: guest.token });
    const notices: string[] = [];
    room.onMessage('notice', payload => notices.push(String(payload?.text || '')));
    room.send('createCharacter', { race: 'Кот', gender: 'male', name: 'ShutdownSaveHero' });
    await waitFor(() => notices.find(message => message.includes('Персонаж создан')), 'character creation');

    const shutdown = await fetch(`http://127.0.0.1:${port}/internal/shutdown`, {
      method: 'POST', headers: { 'x-misty-shutdown-token': token },
    });
    assert.equal(shutdown.status, 202);
    await waitForExit(child, 15_000);

    assert.equal(existsSync(lockFile), false, 'graceful process exit must release the data directory lock');
    const players = JSON.parse(readFileSync(join(dataDir, 'players.json'), 'utf8'));
    assert.equal(players[guest.playerId]?.name, 'ShutdownSaveHero');
    assert.equal(players[guest.playerId]?.race, 'Кот');
  } finally {
    if (room) await Promise.race([room.leave().catch(() => undefined), delay(500)]);
    await stopServer(second);
    await stopServer(child);
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test('graceful shutdown and restart preserve an active durable dungeon run and its player snapshot', { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'misty-active-dungeon-shutdown-'));
  const firstPort = await unusedPort();
  const secondPort = await unusedPort();
  const firstToken = 'c'.repeat(64);
  const secondToken = 'd'.repeat(64);
  const playerId = 'shutdown_active_run_hero';
  const day = new Date().toISOString().slice(0, 10);
  const player = {
    id: playerId, name: 'ActiveRunShutdownHero', race: 'Кот', gender: 'male',
    profession: '', level: 40, strength: 10, dexterity: 10, intelligence: 10,
    defense: 10, vitality: 10, stamina: 10, luck: 10, accuracy: 10,
    health: 73, maxHealth: 100, gold: 500, crystals: 0, gems: 0,
    experience: 0, inventory: '[]', equipment: '{}', collections: '{}',
    quests: JSON.stringify({ dungeonDay: day, dungeonRuns: 1, hpRegenAt: Date.now() }),
  };
  const run = createDungeonRunRecord({
    runId: 'active_shutdown_run',
    requestId: 'active_shutdown_request',
    dungeonId: 'dungeon_40',
    groupId: '',
    leaderId: playerId,
    participants: [{ playerId, health: 73, maxHealth: 100 }],
    bossId: 'boss_40',
    bossHealth: 500,
    seed: 'active_shutdown_request',
    now: Date.now(),
  });
  let first: ChildProcess | undefined;
  let second: ChildProcess | undefined;
  let firstRoom: Room | undefined;
  let secondRoom: Room | undefined;
  try {
    for (const file of staticDataFiles) copyFileSync(join(serverDir, 'data', file), join(dataDir, file));
    writeFileSync(join(dataDir, 'players.json'), JSON.stringify({ [playerId]: player }, null, 2));
    writeFileSync(join(dataDir, 'dungeon_runs.json'), JSON.stringify({ [run.runId]: run }, null, 2));
    seedGuestCredentials(dataDir);

    first = startServer(dataDir, firstPort, firstToken);
    await waitForServer(firstPort, first);
    const firstAuth = await fetch(`http://127.0.0.1:${firstPort}/auth/guest`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playerId, guestProof: testGuestProof(playerId) }),
    });
    assert.equal(firstAuth.status, 200);
    const firstSession = await firstAuth.json() as { token: string };
    const firstClient = new Client(`ws://127.0.0.1:${firstPort}`);
    firstRoom = await firstClient.joinOrCreate('my_room', { playerId, sessionToken: firstSession.token });
    const firstRecovery: any[] = [];
    firstRoom.onMessage('dungeonRunRecovery', payload => firstRecovery.push(payload));
    await waitFor(() => firstRecovery.find(payload => payload?.run?.runId === run.runId), 'active dungeon recovery on initial join');
    assert.equal(firstRecovery[0].run.participants[0].health, 73);

    const shutdown = await fetch(`http://127.0.0.1:${firstPort}/internal/shutdown`, {
      method: 'POST', headers: { 'x-misty-shutdown-token': firstToken },
    });
    assert.equal(shutdown.status, 202);
    await waitForExit(first, 15_000);

    const savedAfterShutdown = JSON.parse(readFileSync(join(dataDir, 'players.json'), 'utf8'));
    const runsAfterShutdown = JSON.parse(readFileSync(join(dataDir, 'dungeon_runs.json'), 'utf8'));
    assert.equal(savedAfterShutdown[playerId].health, 73, 'shutdown must not regenerate or overwrite active-run HP');
    assert.equal(JSON.parse(savedAfterShutdown[playerId].quests).dungeonRuns, 1, 'shutdown must not charge the entry again');
    assert.equal(runsAfterShutdown[run.runId].status, 'active', 'shutdown must leave the durable run resumable');
    assert.equal(runsAfterShutdown[run.runId].roundIndex, 0);
    assert.equal(runsAfterShutdown[run.runId].participants[playerId].health, 73);

    second = startServer(dataDir, secondPort, secondToken);
    await waitForServer(secondPort, second);
    const secondAuth = await fetch(`http://127.0.0.1:${secondPort}/auth/guest`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playerId, guestProof: testGuestProof(playerId) }),
    });
    assert.equal(secondAuth.status, 200);
    const secondSession = await secondAuth.json() as { token: string };
    const secondClient = new Client(`ws://127.0.0.1:${secondPort}`);
    secondRoom = await secondClient.joinOrCreate('my_room', { playerId, sessionToken: secondSession.token });
    const resumedRecovery: any[] = [];
    secondRoom.onMessage('dungeonRunRecovery', payload => resumedRecovery.push(payload));
    const resumed = await waitFor(() => resumedRecovery.find(payload => payload?.run?.runId === run.runId), 'active dungeon recovery after graceful restart');
    assert.equal(resumed.run.roundIndex, 0);
    assert.equal(resumed.run.participants[0].health, 73);
    const savedAfterReconnect = JSON.parse(readFileSync(join(dataDir, 'players.json'), 'utf8'));
    assert.equal(savedAfterReconnect[playerId].health, 73);
    assert.equal(JSON.parse(savedAfterReconnect[playerId].quests).dungeonRuns, 1);
  } finally {
    if (firstRoom) await Promise.race([firstRoom.leave().catch(() => undefined), delay(500)]);
    if (secondRoom) await Promise.race([secondRoom.leave().catch(() => undefined), delay(500)]);
    await stopServer(second);
    await stopServer(first);
    rmSync(dataDir, { recursive: true, force: true });
  }
});
