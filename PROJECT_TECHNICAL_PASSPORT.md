# Технический паспорт Misty-Isles

> Актуализирован 2026-11-17. Рабочая и целевая ветка — `main`; последняя подтверждённая контрольная точка после PR #23: `e6a072f0b8e5aa0fbfbf3eb260385e56c00a1429`. Старые ссылки на ветки и PR ниже являются историческими, если прямо не отмечено обратное. Перед изменениями всегда сверять текущий HEAD и CI.

## 1. Репозиторий и безопасность

- Репозиторий: https://github.com/cosmlool/Misty-Isles
- Основная рабочая ветка: `main`. Изменения для защищённой `main` вносятся короткими временными ветками и PR; после зелёного CI PR объединяется в `main`.
- PR #14 и #15 — закрытые исторические этапы, не являются текущей рабочей базой.
- Не менять игровые правила, числовой баланс, миграции или реальные сохранения в рамках технического аудита без отдельного основания и проверки.
- **Не заменять `server/data` архивами, тестовыми данными или сборками.** Там находятся статические каталоги и runtime-данные.

## 2. Карта кода

| Путь | Назначение |
|---|---|
| `client/src/main.ts` | Основной клиент, экраны, UI и отправка игровых команд |
| `client/public/assets/` | Изображения и `asset-manifest.json` |
| `client/scripts/verify-project.mjs` | Проверка манифеста, ассетов и базовой структуры клиента |
| `client/scripts/audit-assets.mjs` | Отдельная проверка ассетов |
| `server/src/index.ts` | Точка входа сервера, Colyseus room, обработчики команд и runtime-интеграции |
| `server/src/PlayerSchema.ts` | Сетевая схема игрока Colyseus |
| `server/src/*.ts` | Доменные операции, persistence/runtime helpers и расчётные модули |
| `server/data/` | Статические каталоги и локальные runtime-хранилища |
| `server/test/` | Unit-, runtime-, WAL-, crash/recovery- и интеграционные тесты |
| `e2e/` | Playwright: изолированный сервер, браузерные сценарии и диагностика |
| `tools/qa-audit.mjs` | Проверка обязательных файлов, JSON и согласованности lock-файлов |
| `tools/verify-all.mjs` | Единый полный локальный verify |
| `tools/Start-Game.ps1`, `Stop-Game.ps1`, `Check-Game.ps1` | Локальный запуск, остановка и диагностика |
| `.github/workflows/quality.yml` | GitHub Actions Quality Gate |

Корневого `package.json` нет: client, server и e2e — отдельные npm-проекты. Не запускать `npm install` в корне.

## 3. Локальная установка и проверки

Использовать Node.js 22 (как в CI). Все три проекта имеют committed lockfile; установка отсутствующих зависимостей выполняется только через `npm ci`.

Полная последовательность из корня:

```bash
node tools/qa-audit.mjs

cd client
npm ci
npm run verify:project

cd ../server
npm ci
npm test
npm run build

cd ../e2e
npm ci
npm test
```

Playwright требует установленный Google Chrome и свободные порты 5173/2567. Для браузера с UI: `npm run test:headed`; для отчёта: `npm run report`.

### Единая команда VERIFY_PROJECT.bat

`VERIFY_PROJECT.bat` вызывает кроссплатформенный `tools/verify-all.mjs` и выполняет полный набор проверок:

1. Проверка обязательных файлов, JSON и согласованности всех трёх lock-файлов.
2. Установка отсутствующих зависимостей client/server/e2e только через `npm ci`; если lockfile отсутствует, скрипт завершает работу с ошибкой вместо неповторяемого `npm install`. Уже установленные `node_modules` повторно не устанавливаются.
3. Клиентские проверки, ассеты и production build через `npm run verify:project`.
4. Полный серверный набор через `npm test`.
5. Сборка сервера через `npm run build`.
6. Установка/проверка Chrome для Playwright.
7. Полные браузерные сценарии через `e2e/npm test`.

Скрипт останавливается на первой ошибке, печатает этап и команду, завершает работу ненулевым кодом. Требуется Node.js 22, как в CI.

Отдельные команды:
- Client: `npm run build` — TypeScript + Vite; `npm run verify:project` — project checks + asset audit + build.
- Server: `npm test` — последовательный запуск тестов; `npm run build` — TypeScript build.
- E2E: `npm test` — Playwright browser suite.

## 4. GitHub Actions Quality Gate

Workflow `.github/workflows/quality.yml` содержит четыре задачи:

1. **Data, docs and project structure** — `node tools/qa-audit.mjs`, включая наличие и согласованность `e2e/package-lock.json`.
2. **Client TypeScript and Vite build** — `npm ci`, затем `npm run verify:project`.
3. **Server TypeScript build** — `npm ci`, затем `npm test` и `npm run build`.
4. **Playwright browser smoke tests** — `npm ci` для server, client и e2e, установка Chrome и `e2e/npm test`; диагностические артефакты сохраняются даже при ошибке.

Все npm-проекты используют committed lockfiles и чистую установку. Для e2e lockfile создан npm 10/Node.js 22 в CI, затем чистая установка `npm ci` прошла успешно; артефакт `misty-isles-e2e-lockfile` получен и добавлен в репозиторий. Новый CI на HEAD с закреплённым lockfile обязателен.

CI — окончательная проверка изменения. Пустой список commit statuses или состояние pending не являются успехом. Проверять нужно последний HEAD PR, не старый SHA.

## 5. Сохранения и изоляция тестов

- Сервер по умолчанию использует `server/data`.
- `MISTY_DATA_DIR` задаёт отдельный абсолютный каталог; относительный путь сервер отклоняет.
- Runtime-тесты должны создавать временный каталог, копировать туда только нужные статические каталоги и удалять временную папку в `finally`.
- E2E использует синтетические аккаунты и временные сохранения; настоящая папка `server/data` не должна использоваться.
- Не запускать тесты против живого сервера или реальных аккаунтов.
- Перед изменением формата сохранений нужны анализ совместимости, миграционный тест, резервная копия/восстановление и crash/replay-тест.

## 6. Порядок дальнейшей разработки

1. Проверить актуальный HEAD PR и CI на этом SHA.
2. Прочитать паспорт и audit/checkpoint-документы; сверить их с кодом.
3. Для бага сначала получить воспроизводящий тест/сценарий, затем исправлять подтверждённую причину.
4. Не менять игровую механику в рамках инфраструктурной правки.
5. Выполнить релевантные тесты, затем полный локальный verify насколько доступна среда.
6. Зафиксировать commit и дождаться всех CI jobs. При сбое записать job, тест, сообщение, SHA и ссылку на run.
7. Сохранить checkpoint: что изменено, что проверено, что не проверено, текущие HEAD/PR/CI и следующий шаг.
8. Не удалять временные/неиспользуемые файлы до проверки импортов, ссылок, build, тестов и миграций.

## 7. Открытые технические задачи

- Сверять исторические записи в `PROJECT_AUDIT_STATUS.md` с актуальным PR и SHA: документ содержит checkpoint разных веток и периодов.
- Dungeon outbox delivery уже подключён: pending events отправляются при подключении и после результата; сервер отмечает событие delivered после успешного `client.send`, клиент подавляет дубликаты по `eventId` через localStorage. Unit и restart/replay tests покрывают порядок send/ack, сбои и дедупликацию. Это transport ACK после вызова send, не отдельное подтверждение браузера.
- Текущий этап: live `runExpeditionDungeon()` уже подключён к durable resumable lifecycle на ветке `feature/dungeon-live-entry-integration-2026-11-29`: immutable prepared encounter → атомарный entry/attempt commit → per-round WAL commits → terminal-only player snapshot/outbox finalization; добавлены authenticated resume и client recovery button. Encounter formulas/RNG/drop allocation по-прежнему рассчитываются существующим legacy кодом на detached Player snapshots; формулы/баланс намеренно не менялись. Текущая ветка ожидает полного CI пользователя; не считать production integration проверенной/слитой до green CI на точном HEAD.
- Реальные правила AFK лидера, spectator lifecycle и воскрешения должны проверяться отдельно по `DUNGEON_LIFECYCLE_DESIGN.md`; не считать их реализованными только по наличию документа.
- Не менять балансные коэффициенты, цены и шансы без полного аудита и согласования.

## 8. Связанные документы

- `PROJECT_AUDIT_STATUS.md` — история аудита и найденные проблемы.
- `STAGE29_AUDIT.md` — результаты функционального аудита Stage 29.
- `DUNGEON_LIFECYCLE_DESIGN.md` — согласованные правила жизненного цикла подземелий.

Если паспорт противоречит реальному коду или CI, зафиксировать расхождение и обновить его после проверки. Не трактовать предположения как подтверждённые факты.


## 9. Актуализация рабочей схемы — 2026-11-17

- Единственная целевая рабочая ветка проекта — `main`; временные ветки допустимы только для коротких PR в `main`.
- PR #22 и #23 объединены. Последняя подтверждённая точка на момент обновления: `e6a072f0b8e5aa0fbfbf3eb260385e56c00a1429`.
- `README.md` — актуальная точка входа; `README_LAUNCHER.md` — инструкция Windows launcher.
- Исторические stage-документы пока не удаляются автоматически: сначала проверить ссылки, уникальную информацию и влияние на аудит/восстановление.
- `quality.yml` — основной CI workflow. `server-checks.yml` повторяет server test/build, но его удаление отложено: доступ к настройкам branch protection недоступен (GitHub API вернул 403), поэтому нельзя подтвердить, что его status check не является обязательным.
- Не удалять `server/data`, пользовательские сохранения, roster, тесты или исходные игровые ресурсы в рамках косметической чистки.


## 2026-11-29 — CI failure analysis and correction

- User-reported CI failure was inspected on exact failed HEAD `4fa4a3843180917931ece695370fa665f538d1c2` (PR #41). Both required workflows failed only in server test execution; browser smoke, client build, and data/docs quality jobs passed.
- Root cause: `prepareCommittedDungeonEncounterFinalization()` finalized the persisted immutable encounter but did not pass its frozen `outboxEvents` into `prepareDungeonRunFinalization()`. The run became terminal with an empty result outbox. This caused the lifecycle outbox assertions to fail and live solo/group dungeon integration tests to wait until timeout for result notifications.
- Corrected the finalizer to use explicitly supplied events when present, otherwise the immutable `encounter.outboxEvents`, so terminal run + participant snapshots + exact prepared result events are committed together through the same WAL transaction.
- Corrected lifecycle resume test setup: before terminal commit, an outbox file is legitimately absent; the test now treats an absent file as an empty outbox rather than attempting to read a nonexistent file.
- Updated the persistence-writer source regression assertion to accept the current explicit `day` argument in both `persistDungeonResultPlayers()` call sites. The previous regex was stale and failed despite correct production wiring.
- No combat formulas, RNG order, drop allocation, rewards, balance, or player-facing rules changed.
- Fix commits: `548ac82256882e170fc69bd9fd3ae25c05abe771` (outbox publication), `7333e3c80e00c551a6fb63af0a7a4701b46fdd2a` (resume test), `67bd94ff0f857dd74dd18eb555e993df3bf1931d` (source regression assertion).
- Assistant performed source-level diagnosis and patch review only; did not run local tests or CI. PR #41 remains open and must be rechecked by the user on the latest exact HEAD after these commits.

## 2026-11-29 — Dungeon lifecycle retry invariant

- `preparedEncounter` is an immutable entry snapshot; `DungeonRunRecord.participants[*].health` is mutable and advances with durable round commits.
- Idempotent start/resume with an existing prepared encounter must compare the exact frozen encounter and deterministic round plan, but must not compare frozen entry HP to progressed current HP.
- First-time preparation still checks exact entry HP parity and frozen max-health bounds.
- The correction changes no gameplay formulas, RNG sequence, rewards, loot, or network contracts.

## 2026-11-29 — PR #41 merged after green CI

- User confirmed CI passed. GitHub independently verified both required workflows on exact PR #41 HEAD `7ff0635eeda9d48cf476de0dede8939da8ad9ed4`: Server checks run `46253019695` and Misty Isles Quality Gate run `46253019651`; both `completed/success`.
- PR #41 was open, non-draft, mergeable, based on `main` SHA `b199ae6d02882dd004f224d16202da22e801dd7e`; no review submissions or inline review threads were present.
- Squash merge completed successfully. PR #41 is closed/merged. Merge commit: `fb0df8c3e3ca24c36abf477415f6787e0af9dbba`.
- GitHub comparison confirmed `main` was identical to merge commit `fb0df8c3e3ca24c36abf477415f6787e0af9dbba` (0 ahead / 0 behind) immediately after merge.
- Integrated resumable live dungeon lifecycle and the CI correction for immutable encounter resume validation, plus all tests and journal updates from PR #41. No combat formulas, RNG order, loot, rewards, balance, or client protocol were intentionally changed.
- Next: continue the dungeon durability audit from the documented checkpoint, especially crash/recovery regression coverage around entry and terminal boundaries, group disconnect/autosave, and the intermediate HP/lifesteal plan versus frozen terminal HP. Preserve existing formulas; change only when a reproducible defect is established.

## 2026-11-29 — Temporary public admin access

- User explicitly confirmed that they are the only person currently playing and asked to open the admin panel to everyone. The temporary public mode is therefore enabled for every player with a valid authenticated session and a loaded character.
- Removed the server-side player-ID allowlist gate from the authenticated `admin` message handler. The existing authenticated-message wrapper remains in place; unauthenticated messages still cannot reach the handler.
- Admin commands continue to operate only on `this.state.player` for the authenticated room. Client-supplied `playerId`, `isAdmin`, and `role` fields do not select another character or grant authority.
- The existing client admin panel is already present; its explanatory copy now reflects temporary public access. No additional admin actions or gameplay rules were added.
- Updated the isolated WebSocket runtime test: with an empty `MISTY_ADMIN_PLAYER_IDS`, two authenticated players can each run an admin command on their own character, while forged target IDs do not change the other player's save.
- Important temporary exposure: every authenticated player on any deployment running this code can use all admin actions, including `resetCharacter`, on their own character. Do not expose a public multi-player server while this mode remains enabled. Restore an explicit server-side allowlist before inviting other players.
- PR #42 documentation checkpoint was merged after successful push and pull-request Quality Gate runs on exact HEAD `489554d0dac2cbf594e05f2130706e10d8fa0539`; merge commit `d397c2e534e3e72a16ef8685c41c4ff574449568`.
- Admin-access change is on branch `feat/temporary-public-admin-access`; code and regression test are committed. Awaiting user CI on the PR's exact HEAD before integration.


## 2026-11-29 — Admin panel CI failure correction

- CI on PR #43 HEAD `4386373b1408194ab284669d66a7561b18bc2ba9` failed in both required workflows because of one shared server-test failure; all other server tests (546/547), client build, browser smoke tests, and data/docs quality checks passed.
- Failing test: `server/test/guestActionsRuntime.test.ts`, scenario “guest gameplay actions cannot consume rewards or alter character state before character creation”.
- The test still expected the old allowlist denial text (`Нет прав для выполнения этой команды.`) for an uncreated guest. Temporary public admin mode intentionally removed that allowlist gate, and the authenticated admin handler now reaches the existing `requireCharacter()` guard first, correctly returning `Сначала создай персонажа.`.
- Corrected only the stale test expectation. The guest remains unable to execute admin commands or mutate character state before character creation; authenticated players with created characters retain the temporary self-only admin access.
- No production code, admin command behavior, character data, gameplay formulas, or balance changed in this correction.
- Fix commit: `f6d30e89006c9b00f4b91bab60b4a3286e73d5c9`. CI must be rerun by the user on the updated exact PR HEAD; do not merge until both required workflows pass.


## 2026-11-29 — PR #43 merged after green CI

- User confirmed CI passed; GitHub independently verified both required workflows on exact PR #43 HEAD `2f419a05434c1f358a40b91491d0d4c488d24e97`: Server checks run `46257586548` and Misty Isles Quality Gate run `46257586546`; both completed successfully.
- PR #43 was open and mergeable, based on main `d397c2e534e3e72a16ef8685c41c4ff574449568`. Squash merge completed successfully.
- PR #43 is closed/merged. Merge commit: `58ad3d545d9f1bc7815fedee1c518f80b5930228`.
- GitHub confirmed `main` points exactly to `58ad3d545d9f1bc7815fedee1c518f80b5930228`.
- Integrated temporary public admin access, the guest guard regression-test correction, and all associated journal updates. Admin commands remain available to authenticated players with created characters and operate only on their own character.
- Post-merge Server checks and Misty Isles Quality Gate started on the merge commit and were still in progress at checkpoint time. PR-head CI was green; monitor main CI before starting the next code change.
- Next project task remains the dungeon durability audit from the preceding checkpoint: crash/recovery regression coverage around entry and terminal boundaries, group disconnect/autosave, and intermediate HP/lifesteal plan versus frozen terminal HP. Preserve formulas; fix only reproducible defects.


## 2026-11-29 — active dungeon HP versus passive regeneration audit

- Resumed the documented dungeon durability audit after PR #41: entry/terminal WAL boundaries, group disconnect/autosave, and intermediate HP versus frozen terminal HP. Existing entry, round, and finalization tests already cover journal and target-write crash boundaries; no duplicate matrix was added.
- Found a concrete consistency defect: passive health regeneration ran every second for every room, on join, on leave, on dispose, and during global autosave without checking active durable dungeon membership. A participant in a recovered active run could therefore have `players.json` HP increased while `dungeon_runs.json` retained the authoritative lower HP. Disconnect also called regeneration before checking the active-run guard.
- Added `canApplyPassiveHealthRegeneration()` to the dungeon recovery policy and applied it to all passive-regeneration entry points. Active-run participant HP is now owned by the durable run until terminal settlement; players outside active runs and players in terminal runs continue normal regeneration.
- Added regression coverage for active leader/member, unrelated player, and terminal-run player policy. No combat formulas, lifesteal, damage schedule, rewards, RNG, loot, or client protocol changed.
- Source review only; assistant did not run tests or CI. The user reported CI did not pass, but GitHub's latest main Quality Gate run `46261192750` on `023b03cdc112b8bc02276d0c03d56f6cdc40c3c5` is green. The most recent failed runs in the inspected history belong to the already-corrected PR #43 HEAD `4386373b1408194ab284669d66a7561b18bc2ba9`; its corrected PR HEAD later passed both required workflows. New fix branch awaits user CI.
- Branch: `fix/dungeon-passive-regen-lock-2026-11-29`. Do not merge until both required workflows pass on its exact HEAD.
- Next: verify CI, then continue with real group disconnect/autosave runtime coverage and compare intermediate round HP with frozen final HP under lifesteal/buffer cases. Preserve current formulas unless a test proves a defect.


### PR #45 checkpoint — 2026-11-29

- Opened PR #45 against `main` for the active-dungeon passive-regeneration guard. Initial PR HEAD: `a61fb51eff504b7339c57280e1f56348a4654ec6`.
- The PR is not merged. Required CI is pending/has not been confirmed green; do not merge until both required workflows pass on the final exact HEAD.


## 2026-11-29 — PR #45 merged after green CI

- User confirmed CI passed. GitHub independently verified both required workflows on exact PR #45 HEAD `174262980e15b790df31e75e108d39e80c5a2041`: Server checks run `46262588504` and Misty Isles Quality Gate run `46262588522`; both completed successfully.
- PR #45 was open and mergeable against `main` `023b03cdc112b8bc02276d0c03d56f6cdc40c3c5`; squash merge completed successfully. Merge commit: `dd5aaf64debfcb639e9b01e788ae303b3ef2c1b6`.
- Integrated the active-dungeon passive HP regeneration guard, its regression test, and the checkpoint/audit documentation. Active-run HP remains authoritative in the durable dungeon run until terminal settlement; players outside active runs and terminal-run participants retain normal passive regeneration.
- No combat formulas, lifesteal, damage schedules, rewards, RNG, loot, or client protocol were changed.
- Next: continue auditing group disconnect/autosave and compare intermediate round HP with frozen terminal HP for lifesteal/buffer cases. Preserve formulas unless a reproducible defect is established.


## 2026-11-29 — PR #46 and PR #47 merged after green CI

- User confirmed CI passed. GitHub independently verified both required Quality Gate runs on PR #46 exact HEAD `092f2c7ca9fabfb104aecb724245aac41b1be661`: runs `46265041656` and `46265034839`, both successful. PR #46 squash merge commit: `0faee41cde91fc41c6d7bc0a6ac433035d184ec8`.
- GitHub independently verified PR #47 exact HEAD `dc33923fcb0bbafa3dab0ab06ac71df149a0c4c5`: Server checks run `46265152439` and Quality Gate runs `46265152440` and `46265132059`, all successful. PR #47 squash merge commit: `3aad764d7fc68f82d84d2e3507c4d99461a18824`.
- PR #46 records the PR #45 merge checkpoint in the continuity, technical, audit, and live dungeon runtime journals.
- PR #47 adds test-only coverage that executes the existing lifesteal + healing multiplier + buffer HP formula and verifies terminal finalization uses the frozen prepared encounter/player snapshot rather than mutable live player values. The test asserts the formula result; no combat or healing formula was changed.
- Current main includes PR #45, #46, and #47. Next audit focus: group member disconnect/reconnect while a durable dungeon run is active, including offline participant snapshot persistence and result delivery after reconnect. Existing group runtime coverage currently tests member disconnect before dungeon entry, not during an active run.


## 2026-11-29 — PR #48 and PR #49 merged; result delivery audit

- User confirmed CI passed. PR #48 exact HEAD `8a305aae8d2d1b68b62e47b4b2cbce138e4d9679`: Quality Gate runs `46265784757` and `46265777333` both successful; squash merge `9a56e5f79c434e171ad359da8fb816c8f12f014d`.
- PR #49 exact HEAD `36a9449f64146dc66b95661ff3bff0bea35b14b0`: Server checks `46265822326`, Quality Gate `46265822280` and `46265813600` all successful; squash merge `8001a96d40c99a8132e65e98e07841dd5de9ec70`.
- Reviewed disconnect handling: active dungeon participant snapshots are persisted without overwriting the frozen run HP; the active group membership is retained; reconnect restores the participant's active-run view. Outbox delivery is attempted at reconnect and after result commit.
- Reviewed durable result delivery: send-before-ack is intentional at-least-once delivery; unacknowledged sends replay after restart, acknowledged events do not resend, and event delivery is scoped by player ID. Existing recovery tests cover WAL crash between player/outbox writes and real process interruption after transport send.
- Added a test in PR #50 to exercise sequential reconnect delivery for both group members, proving one player's acknowledgement does not consume the other player's pending result and both are idempotent after acknowledgement.
- No runtime code or combat formulas changed in this checkpoint.
- Next: verify CI for PR #50; then continue final audit of autosave/leave/reconnect ownership and any remaining lifecycle boundaries.


## 2026-11-29 — PR #50 merged after green CI

- User confirmed CI passed. GitHub independently verified both required workflows on exact PR #50 HEAD `39df7a45d6479c784ecfab1b3d2b47af78e2092d`: Misty Isles Quality Gate run `46266506943` and Server checks run `46266506997`, both completed with `success`.
- PR #50 was open, non-draft, mergeable, and based on main `8001a96d40c99a8132e65e98e07841dd5de9ec70`. Squash merge completed successfully; merge commit `c863cab97e7fd1cb76679561744e2b540e699bd2`.
- The test verifies reconnect delivery is isolated by participant: each group member receives only their own pending dungeon result; acknowledging one member's event leaves the other member's event pending; acknowledged events are not resent on later reconnects.
- PR #50 contains test and journal changes only. No runtime, combat formula, RNG, loot, reward, balance, or client protocol changes.
- Next: continue the final durability audit of autosave/leave/reconnect ownership and any remaining dungeon lifecycle persistence boundaries. Inspect the current source and existing tests first; add regression coverage only for a demonstrated gap. Preserve combat and reward behavior.


## 2026-11-29 — Active dungeon disconnect and autosave ownership audit

- Audited the live room `onLeave` path. It first verifies that the leaving room still owns the current player/client/session, recovers pending shared state, and detects an active durable dungeon run. For an active-run participant it deliberately skips disconnect-time expedition/quest metadata changes, persists the online group participants' current durable snapshots, then removes only the departing player's online session. Group membership is retained and broadcast to remaining online members.
- Audited `onDispose` and periodic autosave. A disposed room can save only while its player object remains the registered online owner (`canSaveRoomPlayerSnapshot`); the 30-second autosave persists registered online players and blocks passive HP regeneration for active-run participants. Round commits synchronize each online participant from the durable player snapshot before later saves.
- Important execution constraint: the current dungeon handler commits entry, all planned rounds, and terminal finalization synchronously in one server message callback. A socket `onLeave` callback cannot interleave between those synchronous round commits. A process interruption can leave an active durable run; recovery of the remaining rounds and an offline party member is already covered by `dungeonRunLifecycleRuntime.test.ts` (interrupted lifecycle resume and offline group participant resume), while `groupDungeonRuntime.test.ts` covers real reconnect/result replay after process restart.
- Conclusion: no reproducible disconnect/autosave overwrite defect found. A synthetic “disconnect mid-fight” network test would misrepresent the current synchronous runtime; no runtime behavior or combat formula was changed.
- Next: audit reconnect/session replacement and shutdown persistence ordering against active-run ownership, then inspect remaining shared-WAL recovery boundaries. Preserve combat formulas, RNG, rewards, loot, and client protocol unless a reproducible defect is found.


## 2026-11-29 — Session ownership and graceful shutdown audit

- PR #52 merged after green CI: Quality Gate run `46268433600` succeeded on exact HEAD `8b659d109556e10ac38070f6f2d1f462606ce4c4`; squash merge `ff8bc3b64536ef932b36da8a8cb18bb7b250847b`.
- Session lifecycle: `GameRoom.onJoin` validates the session and rejects an already-online player before registering a new room. Online player/client/session-hash maps are then populated as a single synchronous join path. Reconnect immediately dispatches pending result events and sends the active dungeon recovery view.
- Stale lifecycle callbacks are fenced by `isCurrentRoomSession`; room disposal saves are additionally fenced by `canSaveRoomPlayerSnapshot`. A stale room cannot delete or persist over the current session owner. Existing `duplicateSessionRuntime.test.ts` and `playerSessionOwnership.test.ts` cover rejection and ownership fencing.
- Graceful shutdown order: stop periodic autosave in `onBeforeShutdown`; persist registered online players in `onShutdown` after shared-state recovery; propagate persistence errors; retain the data-directory lock until actual process exit. `gracefulShutdownRuntime.test.ts` verifies authenticated loopback shutdown, online-player persistence, lock release, and exclusive data-directory ownership.
- No demonstrated runtime defect. Missing combined coverage: shutdown/restart with an active durable dungeon record and a participant snapshot that must remain in sync. Add that integration regression before considering this boundary fully closed.
- No combat/reward/RNG/loot/balance/protocol changes.


## 2026-11-29 — Active dungeon graceful-shutdown recovery test merged

- PR #53 journal checkpoint passed Quality Gate run `46268976632` on exact HEAD `25ba74d6929c2e836d6bb96cdad71443d0735bdb`; squash merge `6dda978be62a922ea0e3f0d2844f852a949806f3`.
- PR #54 passed Server checks `46269049706` and Quality Gate `46269049737` on exact HEAD `169833d4ee3e3f03cd7dcca3b3ea4c2716770ebc`; squash merge `55fa380e989e280a1434d52a770229d0211dcc56`.
- Added integration coverage for active durable dungeon run across authenticated graceful shutdown and server restart. Assertions cover unchanged participant HP, unchanged paid-entry count, active durable run retained at the same round index, and successful recovery delivery after reconnect.
- Runtime code unchanged. No combat/reward/RNG/loot/balance/protocol changes.
- Next audit focus: shared-WAL target manifest and snapshot validation, journal version/shape fail-closed behavior, recovery order/idempotency, and target coverage for dungeonRuns/outbox.


## 2026-11-29 — PR #56 merged; shared-WAL target shape validation

- User confirmed CI passed. GitHub independently verified Server checks run `46270968132`, Misty Isles Quality Gate pull-request run `46270968111`, and push Quality Gate run `46270962751`; all succeeded on exact PR #56 HEAD `edd824bcec64099f785ad424845b3bc8993cc8f0`.
- PR #56 squash-merged successfully; merge commit `50e2935510254adb9c0029cd472154d43c2623c2`.
- Shared WAL now validates each configured target's expected top-level JSON shape before publishing/replaying: object stores cannot be arrays/null and array stores cannot be objects. Regression tests prove malformed journal payloads fail closed, retain the journal, and do not write targets; malformed new snapshots are rejected too.
- No gameplay, combat, reward, RNG, loot, balance, or client protocol changes.
- Outbox boundary review found that `prepareDungeonRunFinalization` previously checked only the top-level outbox object before cloning it; event-shape validation occurred on dispatch/ack paths. `loadDungeonResultOutbox` also returned a type cast after only top-level object validation.
- PR #57 changes both boundaries to call `validateDungeonResultDeliveryOutbox`; finalization rejects malformed existing records before committing player snapshots, terminal run state, or outbox updates. A regression test asserts all three files remain unwritten on rejection. Await CI; no gameplay or protocol behavior intended to change for valid data.
- Next: verify and merge PR #57 after green CI, then audit cross-file invariants linking terminal runs, participant results, and outbox event IDs/payloads.

## 2026-11-29 — PR #57 merged; terminal dungeon result consistency audit

- PR #57 passed all three required CI runs on exact HEAD `77362255bce0d5c2fe2841804d07ef6ff127b3ad`: Quality Gate pull-request run `46272337275`, Server checks run `46272337193`, and Quality Gate push run `46272330497`; all completed successfully.
- PR #57 squash-merged into main as `da9af1af965eac08aa09ca4625394036ea510e12`. Existing dungeon result outbox records are now fully validated before finalization copies them, and `dungeon_outbox.json` is validated on load.
- Continued the cross-file audit and found that `validateDungeonRunStore` accepted impossible terminal combinations: `completed` with `leader_afk/leader_dead`, `aborted` with `win/loss`, and an `active` run carrying a terminal result. It also did not compare a completed run's terminal outcome with the frozen prepared encounter's `combat.win`.
- PR #58 adds fail-closed validation for these status/outcome invariants and regression tests for each mismatch. This is persistence validation only; no gameplay, combat, reward, RNG, loot, balance, or client protocol changes.
- Next: wait for CI on the exact PR #58 HEAD; after the user confirms CI passed, independently verify all required checks before merge. Then continue the cross-file audit for consistency between terminal participant settlement snapshots and the final durable player records.

### PR #58 CI correction — 2026-11-29

- Initial CI on HEAD `f8237bcf680ce8c40cd0db2a06f07490cde96747` failed in one existing `dungeonRunState.test.ts` assertion (554/555 tests passed). The new validator returned a broader error message when `terminalResult` was absent; the pre-existing test intentionally asserts the legacy missing-result message.
- Corrected validation to preserve the original missing-terminal-result error for absent records, while retaining the new status/outcome pairing error for malformed present records. No validation rule was weakened.
- Correction commit: `53af731b070eea3c935e2b1e115ca12c88fb8755`. CI must be checked again on this exact new HEAD; no merge until all required checks pass.

## 2026-11-29 — PR #58 merged; participant snapshot consistency

- PR #58 passed Quality Gate PR `46281157801`, Server checks PR `46281157743`, and Quality Gate push `46281153624` on exact HEAD `9d413e3308f769e799b4f493db7c2380624edc4f`; squash merge commit: `6772e47aa0bdbe0c26ec2ffe0aab53339a544e67`.
- Runtime validation now enforces terminal run status/outcome consistency and checks completed outcome against frozen prepared encounter combat.win.
- Reviewed the prepared settlement contract end-to-end. `prepareLegacyDungeonSettlement` receives already-mutated detached player snapshots and validates player identity/health, replay history and binding, participant result values, and outbox payload consistency. `createPreparedDungeonEncounter` freezes validated participant records/snapshots and checks damage order, HP, loot allocation, and per-player event payload.
- `commitDungeonRunStart` atomically persists attempt/battle counters, active run, and execution plan; round commits atomically synchronize run participant HP and player HP; lifecycle finalization commits frozen participant player snapshots, terminal run state, and outbox events together. Recovery uses persisted snapshots and does not reapply entry charges.
- Existing lifecycle and adapter tests cover solo/group win/loss, personalized rewards, offline group member recovery, retry idempotency, and WAL interruption. No reproducible mismatch was found; no runtime change was justified.
- Next: inspect reconnect delivery/client dedup behavior and crash windows around send/ack; keep valid delivery semantics unchanged unless a concrete failure is reproduced.



## Dungeon result delivery and deduplication — 2026-11-29

- Current main includes PR #59 (merge 0ea972405dd719f6475c7c104f855927bbba3705).
- Result delivery is per-player and at-least-once: pending events are sorted deterministically, sent to the authenticated participant, and marked delivered only after transport acceptance. A crash or failed acknowledgement leaves the event eligible for replay.
- The reconnect path, terminal recovery path, and successful live lifecycle path all attempt pending-result dispatch. Durable event identity is deterministic from request ID and participant ID; explicit request replay uses the same ID as the stored outbox event.
- Client deduplication uses a player-scoped localStorage key plus an in-session claim set. Persistent history is capped at 500 IDs; browser storage failure degrades to session-only deduplication.
- Existing tests cover transport failure, WAL acknowledgement failure, real process crash/restart replay, per-player event isolation, and browser reload deduplication. No behavior changes were made during this audit.
- Retention of delivered server outbox events and terminal run records remains unverified. Any future cleanup must preserve required replay, recovery, and idempotency behavior.


## Dungeon durable retention — 2026-11-29

- `dungeon_runs.json` and `dungeon_outbox.json` currently have no retention/compaction policy.
- Terminal dungeon runs serve as permanent request-ID idempotency markers. New-run preparation scans all historical runs and rejects a reused request ID before charging attempts. Player quest replay history retains only five entries, so it cannot replace this durable guard.
- Terminal run `preparedEncounter` retains frozen player snapshots, reward/report data and immutable per-player outbox events required for recovery/finalization/replay. Do not delete terminal runs or strip prepared snapshots until a separate permanent tombstone and replay contract are designed.
- Outbox delivery payloads are mirrored in the terminal prepared encounter. A future compactor can consider deleting a delivered outbox entry only after exact event ID/player/message/payload match against a terminal run's immutable prepared event, and only in a shared-WAL transaction. Pending and unmatched events must remain.
- As of main `4b5c97e343f270eef77ed7bcb03202482dfcfa34`, no compaction is implemented; this audit made no runtime changes and deleted no data.
