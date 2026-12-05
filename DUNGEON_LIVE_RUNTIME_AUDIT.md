# Аудит готовности durable lifecycle катакомб к live handler

Дата: 2026-11-28  
Проверенная ветка: `feature/resource-catalog-implementation-2026-11-26`  
HEAD до документационных изменений: `9de20f400978920015ae0efbac81e5066ce6afa0`

## Подтверждённое состояние

- В production `server/src/index.ts` обработчик `runExpeditionDungeon()` остаётся синхронным legacy-проходом: один босс, один расчёт, немедленные изменения Player, награды/добыча и финальная запись через `persistDungeonResultPlayers()`. Сообщение `dungeonRun` по-прежнему находит запись по `DUNGEONS` и вызывает этот handler.
- В `server/data/dungeon_encounters.json` четыре старых dungeon ID (`fl_dungeon_03/06/09/10`) описаны как ровно один encounter → одна boss wave → один существующий босс. Это адаптер совместимости старого контента, а не утверждённые четыре новые катакомбы и не многошаговый runtime.
- Текущий `server/src/dungeonEncounterConfig.ts` валидирует IDs/ссылки/количества и намеренно отклоняет конфигурацию, которую нельзя спроецировать в legacy single-boss контракт. Production handler пока не использует этот конфиг для прохождения ступеней.
- Durable foundation присутствует: `dungeon_runs.json` в shared WAL; versioned `DungeonRunRecord`; frozen participant roster; start transaction; resumable round plan; encounter commit; finalization; recovery routing; result outbox; resurrection snapshot helper. Это подготовленные транзакционные кирпичи, не подключённый live lifecycle.
- `createPreparedDungeonEncounter()` в `dungeonEncounterPreparation.ts` уже валидирует и глубоко замораживает immutable snapshot с результатом боя, заранее выбранными drops/получателями, per-player reports/text и полными player snapshots. JSON recovery validator есть. Тесты покрывают immutability, JSON round-trip, соответствие распределения loot и HP.
- Однако helper и WAL runtime не вызываются production `runExpeditionDungeon()`. Текущий handler продолжает менять live Player до единственной финальной persistence-операции. Поэтому нельзя просто добавить `commitDungeonRunStart()` или round commits: это создаст риск двойного списания попытки, смешанного legacy/durable settlement и orphan active run.

## Контент и игровые правила

- В утверждённом дизайне: четыре катакомбы под нейтральными городами, вход с 40 уровня, ступени проходятся последовательно, предыдущая ступень недоступна повторно в рамках текущего забега, обычные сложные монстры и боссы без волн, группа движется вместе. Нет анимаций и звуков.
- Отдельная спецификация `DUNGEON_LIFECYCLE_DESIGN.md` также закрепляет группу максимум из трёх, отсутствие смены лидера, spectator для погибшего обычного участника, прекращение забега при смерти лидера без воскрешения, 60-минутный AFK лидера с disband всей группы, durable resume после рестарта и отдельные правила свитков воскрешения.
- В текущем legacy handler отсутствуют durable active run, spectator/AFK lifecycle и playable resurrection loop. Наличие recovery UI/helper не означает, что игрок уже может возобновить забег или воскресить союзника в live игре.
- Старый `rooms` в `forgotten_lands.json` — описательные названия, не roster монстров. Текущие encounter JSON также содержит только старых боссов. Не превращать эти данные в новые ступени/составы катакомб без утверждённого состава и уровней.

## Критические границы безопасности

1. Не подключать durable start отдельно от подготовленного settlement: daily attempts/battles должны списываться ровно один раз в той же согласованной схеме.
2. Сначала получить точный parity snapshot текущего legacy handler: combat result, win/loss, all random drop IDs and recipients, post-combat HP/healing, per-player XP/gold/counters/inventory/quests/reports/outbox. Все RNG outcomes фиксируются единожды до commit.
3. Retry/restart должны использовать только committed prepared snapshot; нельзя пересчитывать по текущему equipment/buffs или заново бросать RNG.
4. Finalization должна применять только frozen player snapshots + terminal run + outbox в одной WAL transaction.
5. Смерть/ spectator semantics ещё требуют отдельной сверки с текущим условием legacy victory и HP clamp. Не менять формулы или трактовку смерти в рамках extraction.
6. Текущий `DUNGEON_LIVE_HANDLER_INTEGRATION.md` содержит историческую шапку с другой веткой `stage29/clean-validation-recovery` и старым checkpoint SHA. Не считать эту шапку текущим состоянием `feature/resource-catalog-implementation-2026-11-26`; фактическая проверка выполнена по указанной здесь ветке и HEAD.

## Следующий технический этап

Сначала реализовать и протестировать **pure legacy-settlement adapter/parity boundary**, который строит `PreparedDungeonEncounter` из уже рассчитанных результатов legacy handler, не меняя момент RNG, формулы, порядок начислений, HP, drops или live persistence. Добавить regression tests на win/loss, соло/группу, персональные модификаторы XP/gold, healing, exact loot recipient, request/outbox payload и полные player snapshots. Сравнить подготовленные snapshots с прежним результатом legacy runtime.

Только после успешного parity доказательства в отдельном этапе переключать handler на durable start → prepared encounter commit → finalization. Многоступенчатые катакомбы, roster новых монстров, смерть/spectator/AFK и клиентские действия не смешивать с этим первым переходом.

## Изменения этого аудита

Только документация. Не менялись production code, encounter JSON, dungeon content, combat formulas, RNG, rewards, drops, player saves, client protocol или PR state. Пользователь сообщил, что CI прошёл; workflow самостоятельно не запускались.


## Pure legacy settlement adapter — 2026-11-28

Added `server/src/dungeonLegacySettlementAdapter.ts` as a pure mapping boundary from the already-calculated legacy result into `PreparedDungeonEncounter`.

- The adapter accepts the frozen ordered roster, existing combat result, already-rolled drop IDs and recipients, each participant's post-healing HP, already-calculated personalized XP/gold, exact report/result text, complete `Player.toJSON()` snapshot, and exact legacy request/outbox event.
- It does not call combat math, RNG, healing, reward calculation, clocks, persistence, or network sends.
- It verifies roster order; player snapshot ID/HP; both saved request-history representations (`dungeonLastRequest` and `dungeonRequestHistory`) including report, text and binding; and the outbox event ID/run ID/recipient/message/payload. It then delegates immutable snapshot validation and freezing to `createPreparedDungeonEncounter()`.
- `PreparedDungeonEncounter` now optionally retains the exact per-participant outbox events. The field is optional so previously persisted version-1 prepared snapshots remain readable; when supplied, it is strictly validated against the frozen roster, reports, result text and request ID.
- Regression fixtures cover all four legacy outcome/party combinations: solo win, group win, solo loss and group loss. Assertions cover individualized XP/gold, post-healing/clamped HP, exact drop recipients, full player snapshots, request replay binding, outbox payload, JSON recovery of frozen outbox events, immutability and input non-mutation.

### Deliberate limit

The adapter is not yet called from production `runExpeditionDungeon()`, and no WAL transaction or live behavior was changed. The new tests validate the adapter contract with explicit legacy-shaped fixtures; they are not yet a golden comparison captured from a live runtime execution. The next safe step is a narrow, side-effect-free capture at the existing handler's settlement point plus parity assertions against its actual pre-persistence Player snapshots and events. Only after that proof should the live handler be switched to durable start/encounter commit/finalization.

No combat formulas, RNG call order, loot selection, reward modifiers, healing, attempt charging, request replay behavior, client protocol or player persistence timing changed. CI/tests were not run by the assistant; the user checks CI.


## Live legacy settlement capture — 2026-11-28

The user confirmed CI passed on the preceding adapter-only HEAD `a62248f`. The current runtime-capture commits are newer and have not yet been checked by CI.

- Production `runExpeditionDungeon()` now calls `prepareLegacyDungeonSettlement()` immediately before the existing `persistDungeonResultPlayers()` call in both victory and defeat branches.
- The capture takes the actual existing `combatPlan`, ordered participant IDs, already-rolled and allocated drop IDs/recipients, pre/post HP, actual per-player credited XP/gold, per-player loot IDs, exact member report/result text, complete `Player.toJSON()` snapshots and the exact request/outbox events already produced by the legacy settlement helper.
- Per-member report/text values are retained during the existing result loop; no second report calculation, reward calculation, healing, random roll, drop allocation, or clock read is introduced. `preparedAt` uses the already-recorded activity timestamps.
- The prepared snapshot is shadow-captured and not yet written to WAL or used as the source of live persistence. Existing `persistDungeonResultPlayers()`, rollback snapshots, deferred sends, replay behavior and outbox delivery remain the production path.
- Capture validation is fail-open for normal runtime: a capture error is logged and legacy persistence proceeds unchanged. With `MISTY_DUNGEON_PARITY_STRICT=1`, the same error is rethrown so integration tests cannot silently pass when the capture contract is broken.
- `groupDungeonRuntime.test.ts` enables strict capture on both server starts (including the restart/replay phase), covering real group win and loss. `dungeonAttemptsRuntime.test.ts` enables it for real solo win and loss plus personalized XP/gold modifier scenarios. The adapter unit suite also now exercises the exact `prepareDungeonMemberQuestSettlement()` helper and its generated request/outbox event rather than only a hand-written event fixture.
- The server test script already includes both runtime suites and the adapter suite; no script expansion was needed.

### Compatibility boundary

No combat formula, RNG call order, loot roll/allocation, healing, XP/gold amount, attempt charging, request replay, player save timing, client protocol or dungeon data changed. The capture creates an immutable shadow object and is not yet durable lifecycle integration.

Static GitHub source review confirms both live branches call the adapter before persistence and both runtime suites set strict mode. Tests and CI were not run by the assistant. The user must check CI on the current HEAD.

Next: after the user confirms CI for this HEAD, review the strict runtime results. If green, the next bounded stage is a transactional durable commit design that replaces the legacy one-shot persistence atomically (not a partial durable start). Keep multi-step catacomb rooms and new combat rules out of that transition.


## 2026-11-28 — атомарное подключение live settlement к shared WAL

Пользователь подтвердил CI как прошедший на предыдущем HEAD `8149085e889d00055542fffa0dc64b3b5ec91cfc` (этап live shadow capture). Изменения этого этапа сделаны уже после указанной проверки; новый HEAD ожидает отдельной проверки пользователя.

### Production integration

- `runExpeditionDungeon()` больше не использует shadow-only capture. Для победы и поражения он формирует immutable `PreparedDungeonEncounter` из фактических уже рассчитанных результатов legacy handler.
- До фиксации сохраняются фактические ordered participant IDs, request binding, исходные и конечные HP, индивидуальные XP/gold, loot IDs и получатели, точные reports/result texts, полные нормализованные Player snapshots и outbox events.
- Создаётся terminal run envelope с реальным временем начала, лидером, группой, roster и boss identity. Он не публикуется как active run.
- Новый `commitPreparedLegacyDungeonSettlement()` в рамках **одной** `sharedStateRuntime.transactWithRecovery()` транзакции:
  1. проверяет/прикрепляет immutable encounter к run envelope;
  2. строит terminal outcome только из committed prepared encounter;
  3. объединяет frozen snapshots участников с полным player store, сохраняя всех неучаствующих персонажей;
  4. записывает `players.json`, terminal `dungeon_runs.json` и pending `dungeon_outbox.json` одним shared-WAL commit.
- Дневная попытка, уже учтённая существующим legacy settlement, попадает в тот же финальный Player snapshot и фиксируется вместе с наградами, HP, terminal run и outbox. Отдельный durable start и промежуточный active-run commit не добавлялись.
- Outbox delivery и ACK остаются после durable commit. Если отправка/ACK прервётся, pending event остаётся доступен для повторной доставки; event IDs и клиентская дедупликация сохранены.
- Повторная финализация того же prepared snapshot идемпотентна. Другой snapshot для уже terminal run отклоняется. WAL recovery восстанавливает все три целевых файла из одного журнала.
- При ошибке до создания WAL live Player возвращается к durable snapshot/rollback snapshot. При незавершённом WAL сервер не публикует несогласованное состояние и блокирует последующие записи до recovery.
- Полные snapshots участников нормализуются до capture; финализация не перезаписывает их более старыми значениями. Остальные online/saved игроки сохраняются в общем players store.

### Tests and files

- Новый `server/src/dungeonLegacySettlementCommitRuntime.ts` — composition layer для atomic commit.
- `server/src/dungeonPreparedEncounterFinalizationRuntime.ts` принимает полный player store и поверх него накладывает frozen participant snapshots.
- Новый `server/test/dungeonLegacySettlementCommitRuntime.test.ts` проверяет один commit с тремя WAL targets, сохранение постороннего игрока, terminal outcome, outbox, повторную идемпотентность и recovery после прерывания target write.
- `groupDungeonRuntime.test.ts` теперь проверяет terminal durable runs и outbox для group win/loss; `dungeonAttemptsRuntime.test.ts` — terminal records для solo win/loss. Удалён прежний strict-capture env flag: capture теперь является обязательной частью production persistence, а не fail-open shadow side effect.
- Новый тест добавлен в `server/package.json`.
- Ошибки capture/подготовки до commit откатывают live Player snapshots; commit failure использует WAL recovery и сверку с durable player store.
- Статически перечитаны production handler, settlement adapter, commit/finalization helpers, shared WAL, run validator, outbox delivery, runtime suites и новый WAL test. Это source review, не запуск тестов.

### Границы этапа

- Не менялись combat formulas, RNG call order, loot rolls/recipients, healing, XP/gold modifiers, attempt limit/charging rules, reports, request IDs, client protocol или dungeon content.
- Это атомарная фиксация уже рассчитанного legacy single-boss encounter. Она **не** означает, что active run уже сохраняется между раундами, что игрок может возобновить бой после рестарта, или что реализованы spectator/AFK/resurrection и новые многоступенчатые комнаты.
- CI и тесты после предыдущего подтверждённого пользователем HEAD `8149085` ассистентом не запускались. Текущий код ожидает пользовательскую CI-проверку.

### Следующий шаг

После CI на текущем HEAD продолжить полноценный resumable lifecycle: атомарный вход/списание попытки и durable active run, затем сохранение каждого разрешённого раунда и восстановление после рестарта. Сохранить текущие combat/reward semantics; не добавлять новые комнаты/roster монстров в рамках этого технического этапа.


### Final GitHub ref refresh — 2026-11-28

- Финальный HEAD после production code, runtime tests, WAL tests и журналов: `fa75ccf3b3b099b8ed8703706a5b681f953a829b`.
- PR #39 остаётся open, Draft, not merged; base `main`; рабочая ветка `feature/resource-catalog-implementation-2026-11-26`.
- Пользовательский CI pass был подтверждён для предыдущего HEAD `8149085e889d00055542fffa0dc64b3b5ec91cfc`. На финальном HEAD `fa75ccf` CI ещё ожидается.
- Ассистент не запускал тесты, CI или workflows. Source review и повторное чтение журналов выполнены; тестовые результаты не заявляются.

## 2026-11-28 — исправлены причины падения CI в durable dungeon settlement

- Пользователь сообщил, что CI не прошёл. Изучены оба workflow PR #39 на проверенном GitHub merge commit `67001ffb3d9b3d2b8e98796de8c9c4a174a34643` (head `6799be24af8e965bf7d80cf8e7274568aeb35c09`): Quality Gate и Server checks падали на одном наборе серверных тестов; 533 из 539 прошли.
- Две runtime-проверки (solo и group dungeon) завершались тайм-аутом до отправки результата. Причина — durable run envelope отклонял корректный текущий HP персонажа, когда он был выше вычисленного effectiveMaxHealth (в legacy saves/test fixtures такое превышение реально присутствует). При создании snapshot run теперь верхняя граница maxHealth равна `Math.max(effectiveMaxHealth(player), hpBefore)`; фактический HP не обрезается, боевой расчёт/лечение/награды не меняются.
- Три проверки `dungeonLegacySettlementCommitRuntime.test.ts` передавали пустой `runs` store, хотя контракт atomic commit требует заранее созданный run envelope. Все четыре fixture calls теперь передают свой корректный `{ [run.runId]: run }`, включая сценарий stale recovery (где проверка recovery по-прежнему должна срабатывать первой).
- Проверка `playerPersistenceWriters.test.ts` ожидала устаревшую сигнатуру legacy persistence. Обновлено ожидание на фактический вызов атомарного commit с `preparedEncounter`, `durableRun` и rollback snapshots.
- Изменены: `server/src/index.ts`, `server/test/dungeonLegacySettlementCommitRuntime.test.ts`, `server/test/playerPersistenceWriters.test.ts`.
- Статически перечитаны обновлённые файлы после записи. Ассистент не запускал тесты и не запускал/перезапускал CI; исправления ожидают пользовательской проверки.
- Workflow build был пропущен вследствие раннего падения server test step; успешная сборка нового HEAD не заявляется.
- Следующий шаг: пользователь проверяет CI на новом HEAD. Не объединять PR #39; после успешной проверки продолжить следующий записанный этап durable active-run entry/per-round commit/recovery.

## 2026-11-28 — repeat CI diagnosis and correction

- Both workflows on HEAD `00cd75ebadb16f2d3663b1d3c67ab13f4efb7520` failed at the same server test stage: 536/539 passed, 3 failed. Browser smoke, client TypeScript/Vite build, and data/docs audit passed. Server build was skipped because transaction recovery tests failed first.
- Solo and group dungeon runtime tests timed out for one shared production defect: `runExpeditionDungeon()` referenced `runStartedAt` without declaring it in the method scope. The resulting runtime exception prevented win settlement from emitting combatResult. Added one local timestamp after entry/attempt validation and before combat resolution; both win and loss durable run creation use it.
- The third failure was a stale source assertion requiring the previous `else { applyPlayerSave(rollbackSnapshot) }` rollback path. The current WAL-aware behavior recovers a pending journal first, then reconciles from the durable players store, falling back to the rollback snapshot only when no durable player record exists. Updated the test to assert the new contract rather than reintroducing old behavior.
- Added a permanent rule to `AI_WORK_RULES.md`: approved new implementations replace conflicting old runtime logic; do not keep parallel legacy/fallback paths. Protect existing player saves through data migration, not by retaining old gameplay implementations. Transitional adapters must be narrow and removable.
- Changed: `server/src/index.ts`, `server/test/playerPersistenceWriters.test.ts`, `AI_WORK_RULES.md`.
- Static post-commit review confirms one local `runStartedAt` declaration in the dungeon handler, two references for win/loss, updated WAL assertion, and the new instruction. Tests/CI have not been run after these fixes.
- Next: user verifies CI on the new HEAD. If green, continue durable active-run entry/per-round commit/recovery; when the new dungeon runtime takes over, fully replace the legacy one-shot runtime rather than maintaining two parallel combat implementations.
## 2026-11-28 — immutable resumable execution preparation

- Added `server/src/dungeonRunExecutionPreparation.ts`. It validates the active run and prepared encounter identity, checks the frozen entry HP against the run's participant HP, and creates the deterministic round plan from the already-calculated aggregate combat result.
- Exact damage totals are conserved across round slices. The helper does not calculate combat, call RNG, select loot, heal, or issue rewards.
- Updated `validateDungeonRunStore()` so the prepared encounter's `hpBefore` remains bound to entry-time health while `participants[id].health` can legitimately change after durable round commits. Prepared final HP is bounded by the participant's frozen max HP, and snapshot ownership remains checked.
- Added `server/test/dungeonRunExecutionPreparation.test.ts` and registered it in `server/package.json`. Coverage includes JSON restart after a round, frozen settlement preservation, exact round schedule, idempotency/conflict rejection, and compatibility with atomic attempt charging.
- Static GitHub reread confirms the helper, validator change, test and package registration are present. Tests and CI were not run by the assistant; the user checks CI.
- This is not live lifecycle integration. Production still uses the terminal one-shot handler and does not create active runs or expose round actions.
- Next bounded step: connect prepared execution to the shared-WAL entry transaction (attempt/battle counter + active run in one commit), then add authenticated resume/advance actions and per-round commits. Keep rewards and outbox delivery terminal-only.
## 2026-11-28 — исправления двух CI assertions на HEAD 4fff3d8

- На HEAD `4fff3d87d135a504ec836ca7b7c5cf579313df91` оба workflow упали только на двух серверных assertions: 542/544 теста прошли; browser smoke, client build и data/docs audit прошли. Server build был пропущен после test failure.
- Ошибка в новом integration test: fixture не задавал `dungeonDay`, поэтому существующая и правильная логика трактовала запись как новый день и сбрасывала `dungeonRuns` в 0 перед списанием попытки. Исправлен fixture: обе записи игроков явно принадлежат проверяемому дню; ожидания по попыткам остаются 1 и 2.
- Ошибка в startup validator test: он ожидал отклонения `hpBefore=99` только потому, что это не совпадало с durable current HP=100. Это противоречило новому инварианту: immutable entry HP может отличаться от текущего HP после уже зафиксированных раундов. Тест теперь подаёт невозможный `hpBefore=121` при `maxHealth=120`, проверяя настоящий защитный инвариант.
- Production behavior не менялся. Изменены только `server/test/dungeonRunExecutionPreparation.test.ts` и `server/test/dungeonRunState.test.ts`.
- Статическая сверка после коммитов обязательна; тесты и CI после исправлений не запускались ассистентом.
- Следующий шаг: пользователь проверяет CI на новом HEAD. После green продолжить атомарный WAL entry commit.


## 2026-11-28 — атомарный WAL commit подготовленного активного забега

- CI подтверждён пользователем как успешный на предыдущем HEAD `6c4461c369a4564528c864efce0a993643040ffe`: оба workflow завершились с `success`. Изменения этого этапа новее и ожидают отдельной проверки.
- Расширен `server/src/dungeonRunStartRuntime.ts`: если передан уже рассчитанный immutable `PreparedDungeonEncounter`, runtime сначала готовит списание дневных попыток и счётчиков боёв через `prepareDungeonRunStart()`, затем прикрепляет encounter и детерминированный round plan через `prepareDungeonRunExecution()`. Обе части попадают в один `transactWithRecovery()` и один shared-WAL commit файлов `players.json` + `dungeon_runs.json`.
- В активный run сохраняются замороженный roster, полный prepared encounter, round plan и курсор следующего раунда. В player snapshots сохраняются дневная попытка и battle counter; HP и награды будущих раундов не применяются при входе.
- Повтор того же request/run и того же prepared snapshot идемпотентен и не списывает попытку повторно. Конфликтующий prepared snapshot отклоняется. Если recovery обнаружил WAL replay, устаревшие входные snapshots отклоняются до записи.
- Добавлен `server/test/dungeonRunStartExecutionRuntime.test.ts`: атомарное сохранение encounter/round plan/attempt/battle counters, сохранение исходного HP при входе, idempotent retry, конфликт snapshot и recovery после прерывания записи players target. Тест зарегистрирован в `server/package.json`.
- Статически перечитаны runtime, новый test, package script и существующие WAL/start helpers после записи. Ассистент не запускал тесты и CI.
- Важная граница: production `runExpeditionDungeon()` пока не вызывает этот prepared-entry runtime; live handler остаётся синхронным legacy one-shot и сразу завершает encounter. Этот этап готовит и проверяет атомарную транзакцию, но ещё не включает player-facing resumable run.
- Следующий этап: заменить production one-shot entry на подготовленный active-run commit; добавить authenticated resume/advance action и атомарное сохранение каждого раунда через `commitDungeonRunRound()`. Финальные rewards/player snapshots/outbox должны применяться только на terminal commit. Не сохранять старый one-shot runtime как параллельный fallback.


### Final ref refresh — prepared dungeon entry stage, 2026-11-28

- Runtime commit: `ae5a38a9d80ac55c481c9202dd15baf937b7f0ca`.
- Test commit: `b8b1cd017af3b958a492bdcf631f1c2379fe900c`; test registration: `30cfaa9d0d66461dd7b1e023d7a144ea4709c5e0`; WAL recovery assertion correction: `ca5f97a98a6e89128def228bf34ee95ac2079445`.
- Journal commits: lifecycle design `6904a2d9d808c38068c0a01ebf3947a5acf2fb45`, runtime audit `8c4cdbec839cca796c5fd73c22c1fb67d2877914`, audit status `4613d26464649227245041ce40057368edd6c2c9`, checkpoint `633137281d1f30c4f246351adb06cb4aebf74d1a`.
- Final source/test HEAD before this ref-refresh note: `ca5f97a98a6e89128def228bf34ee95ac2079445`. PR #39 remains open/Draft/not merged, base `main`.
- Workflows were observed in progress on `ca5f97a`; do not treat them as green for this stage. The final journal commit will create a new HEAD and must be checked by the user.
- Assistant did not run tests or CI. Static GitHub reread confirmed the corrected WAL test uses the transaction store's actual journal-file contract and that the new suite is registered.
- Next: after user CI confirmation, wire the prepared-entry commit into the production dungeon handler and add authenticated round advancement/recovery. The existing production handler is still one-shot; no player-facing resumable runtime is claimed.


### CI correction — 2026-11-28

- Пользователь сообщил о провале CI на HEAD `08f5f899f5ba0115da8ca1d5af163e3b9441372c`. Оба workflow падали только на двух assertions в новом `dungeonRunStartExecutionRuntime.test.ts`; остальные 545 из 547 server tests прошли, client/browser/docs checks были успешны.
- Причина: тест ожидал `bossDamageByRound: [25, 25]`, но prepared encounter задаёт суммарный урон участников по боссу `50 + 40 = 90`; корректное равномерное целочисленное распределение на два раунда — `[45, 45]`. Production-код верен; исправлены только два одинаковых ошибочных ожидания (обычный commit и WAL recovery test).
- Исправление: `8984cd98b3b111d692b4968231a2649936dc31b9`.
- Ассистент не запускает CI/тесты. Нужно дождаться проверки пользователем на актуальном HEAD, не считать CI пройденным заранее.


## 2026-11-28 — live handler boundary после подтверждённого CI

- CI на PR #39 HEAD `a2eff43f4d9b0ec6fa454c166726cbc589ce28ad` подтверждён: Server checks run `46175433765` и Misty Isles Quality Gate run `46175433755` — оба success.
- Текущий `Room.runExpeditionDungeon()` в `server/src/index.ts` всё ещё рассчитывает один полный boss encounter синхронно и сразу завершает его. До создания prepared settlement он мутирует Player objects, списывает попытки, применяет HP/XP/gold/loot, квесты и отчёты. После этого сохраняет terminal run/player/outbox через atomic settlement commit.
- Наличие `commitDungeonRunStart()`, `commitDungeonRunRound()`, `resolveDungeonRequestRecovery()` и finalization helpers само по себе не означает resumable live flow: текущий handler их не вызывает.
- Безопасный порядок интеграции: (1) вынести полную encounter calculation в detached preparation без изменения legacy formulas/RNG order; (2) зафиксировать immutable prepared encounter; (3) атомарно сохранить entry attempt/counters + active run + player snapshots; (4) добавить authenticated resume/advance и round commit; (5) terminal-only finalization для rewards/outbox; (6) удалить one-shot runtime вместо параллельного fallback.
- Не выполнять прямое start commit перед существующим side-effecting handler: это создаёт окно двойного списания/несогласованного run.
- Этот этап — source audit и журналирование; production code не менялся. Ассистент не запускал тесты/CI.


## 2026-11-29 — правило main integration

Пользователь разрешил интеграцию в `main` сразу после успешного прохождения предусмотренных проверок/CI на точном HEAD. Перед merge обязательно проверить обязательные workflow, точный SHA, base и конфликты; после merge проверить merge commit и main. При неуспешном/неполном CI или изменении HEAD не интегрировать. Work mode запрещён; работа ведётся в обычном чате.


## 2026-11-29 — detached snapshot preparation boundary

The production dungeon handler now constructs detached Player instances for all participants before combat calculation. Persisted schema fields are copied through the save JSON contract; server-only cooldown fields and legacy coordinates are copied explicitly. The settlement persistence helper builds the all-player snapshot from detached copies and only synchronizes participant online objects after the terminal shared-WAL commit succeeds.

Added `server/test/dungeonPlayerSnapshot.test.ts` and registered it in the server test script. The test asserts persisted JSON parity, preservation of server-only fields, mutation isolation, and invalid source rejection.

This reduces the risk of leaking partially calculated combat state into live in-memory players before durable commit. It does not yet expose resumable combat: the handler remains one-shot and active entry/round commits are still not wired. No combat formulas or reward rules were intentionally changed. CI must be checked on the new exact HEAD before integration.

The user has also explicitly authorized immediate merge to `main` after required checks pass on the exact current SHA. Verify SHA/workflows/base/conflicts before merge and verify the resulting main commit afterward; never bypass CI.


## 2026-11-29 — live lifecycle wiring

- PR #40 was confirmed green on exact HEAD `e390d928024dcb9fa91ffba298b584de415d28de`: Server checks `46244098516` and Quality Gate `46244098595`, both success. It was merged into main as `b199ae6d02882dd004f224d16202da22e801dd7e`.
- New working branch: `feature/dungeon-live-entry-integration-2026-11-29`.
- The live handler now calls `commitPreparedDungeonRunLifecycle()` after the legacy formula/reward preparation has produced an immutable `PreparedDungeonEncounter` on detached Player copies.
- The lifecycle performs atomic entry + prepared encounter, individual round commits, and terminal finalization/outbox. Complete player store is passed through each transaction.
- Added authenticated resume action and client recovery button. Retry reuses persisted encounter and cursor; no combat/RNG/drop recalculation occurs after entry is committed.
- Active-run lock prevents participant mutations before finalization. Progress callbacks sync online Player instances after every durable commit, protecting the committed store from autosave and shared writers. Disconnect handling avoids overwriting the frozen quest snapshot.
- Removed the old one-shot legacy settlement commit helper and test. The adapter that converts existing legacy calculations into the immutable encounter remains in use; it is not a parallel persistence fallback.
- Added `dungeonRunLifecycleRuntime.test.ts` and registered it. It covers success, unrelated player preservation, outbox creation, interruption after entry/first round, and idempotent resume.
- Static reread completed. Assistant did not run local tests or CI; current HEAD requires user validation.
- Next audit: validate full CI/E2E; add crash-boundary matrix for entry and terminal commits; verify disconnect/autosave and group roster handling; inspect intermediate round HP versus frozen terminal HP for lifesteal cases without changing combat formulas unless a test demonstrates a defect.


## 2026-11-29 — CI failure analysis and correction

- User-reported CI failure was inspected on exact failed HEAD `4fa4a3843180917931ece695370fa665f538d1c2` (PR #41). Both required workflows failed only in server test execution; browser smoke, client build, and data/docs quality jobs passed.
- Root cause: `prepareCommittedDungeonEncounterFinalization()` finalized the persisted immutable encounter but did not pass its frozen `outboxEvents` into `prepareDungeonRunFinalization()`. The run became terminal with an empty result outbox. This caused the lifecycle outbox assertions to fail and live solo/group dungeon integration tests to wait until timeout for result notifications.
- Corrected the finalizer to use explicitly supplied events when present, otherwise the immutable `encounter.outboxEvents`, so terminal run + participant snapshots + exact prepared result events are committed together through the same WAL transaction.
- Corrected lifecycle resume test setup: before terminal commit, an outbox file is legitimately absent; the test now treats an absent file as an empty outbox rather than attempting to read a nonexistent file.
- Updated the persistence-writer source regression assertion to accept the current explicit `day` argument in both `persistDungeonResultPlayers()` call sites. The previous regex was stale and failed despite correct production wiring.
- No combat formulas, RNG order, drop allocation, rewards, balance, or player-facing rules changed.
- Fix commits: `548ac82256882e170fc69bd9fd3ae25c05abe771` (outbox publication), `7333e3c80e00c551a6fb63af0a7a4701b46fdd2a` (resume test), `67bd94ff0f857dd74dd18eb555e993df3bf1931d` (source regression assertion).
- Assistant performed source-level diagnosis and patch review only; did not run local tests or CI. PR #41 remains open and must be rechecked by the user on the latest exact HEAD after these commits.

## 2026-11-29 — CI finding: retry after durable round

The lifecycle resume regression exposed an invalid validation assumption: the current run participant HP advances after each durable round, but the prepared encounter retains entry HP. `prepareDungeonRunExecution()` now distinguishes first-time preparation from already-committed reuse. Existing snapshots are accepted only with exact encounter and round-plan parity; entry HP checks apply only before the first execution commit. No combat or reward logic changed.

## 2026-11-29 — PR #41 merged after green CI

- User confirmed CI passed. GitHub independently verified both required workflows on exact PR #41 HEAD `7ff0635eeda9d48cf476de0dede8939da8ad9ed4`: Server checks run `46253019695` and Misty Isles Quality Gate run `46253019651`; both `completed/success`.
- PR #41 was open, non-draft, mergeable, based on `main` SHA `b199ae6d02882dd004f224d16202da22e801dd7e`; no review submissions or inline review threads were present.
- Squash merge completed successfully. PR #41 is closed/merged. Merge commit: `fb0df8c3e3ca24c36abf477415f6787e0af9dbba`.
- GitHub comparison confirmed `main` was identical to merge commit `fb0df8c3e3ca24c36abf477415f6787e0af9dbba` (0 ahead / 0 behind) immediately after merge.
- Integrated resumable live dungeon lifecycle and the CI correction for immutable encounter resume validation, plus all tests and journal updates from PR #41. No combat formulas, RNG order, loot, rewards, balance, or client protocol were intentionally changed.
- Next: continue the dungeon durability audit from the documented checkpoint, especially crash/recovery regression coverage around entry and terminal boundaries, group disconnect/autosave, and the intermediate HP/lifesteal plan versus frozen terminal HP. Preserve existing formulas; change only when a reproducible defect is established.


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


## 2026-11-29 — Reconnect/session ownership and shutdown ordering

- PR #52 merged after the user confirmed CI passed; Quality Gate run `46268433600` succeeded on exact PR HEAD `8b659d109556e10ac38070f6f2d1f462606ce4c4`. Merge commit: `ff8bc3b64536ef932b36da8a8cb18bb7b250847b`.
- Reconnect registers a validated session only after rejecting any player already present in `ONLINE_PLAYERS`; it then sends that participant's pending outbox events and active-run recovery view.
- Old room `onLeave` requires matching player object, client, and session hash. `onDispose` save is allowed only while the same player object remains the registered owner. This prevents a stale room from deleting or persisting over a replacement owner. Existing tests: `duplicateSessionRuntime.test.ts`, `playerSessionOwnership.test.ts`.
- Graceful shutdown stops autosave before the final save; final save first recovers pending shared state, then persists online players. Save errors propagate rather than allowing a normal shutdown path to report success; data-directory lock is retained until process exit. Existing test: `gracefulShutdownRuntime.test.ts`.
- No reproducible runtime defect identified. Current graceful-shutdown test does not include an active durable dungeon run, so a targeted integration test remains necessary to prove active run/player snapshot parity across graceful shutdown and restart. Existing lifecycle tests separately cover interrupted-run resume and offline party-member recovery.
- Next: test active-run graceful shutdown/restart and verify no duplicate entry charge or snapshot drift; after that, inspect remaining shared-WAL recovery boundaries. Do not change combat formulas, RNG, rewards, loot, or client protocol absent a reproduced bug.


## 2026-11-29 — Active dungeon graceful shutdown/restart regression merged

- PR #53 journal-only checkpoint: Quality Gate `46268976632` succeeded on exact HEAD `25ba74d6929c2e836d6bb96cdad71443d0735bdb`; merge `6dda978be62a922ea0e3f0d2844f852a949806f3`.
- PR #54 test-only integration regression: Server checks `46269049706` and Quality Gate `46269049737` succeeded on exact HEAD `169833d4ee3e3f03cd7dcca3b3ea4c2716770ebc`; merge `55fa380e989e280a1434d52a770229d0211dcc56`.
- The new test seeds a durable active run and matching player snapshot, joins the player, performs authenticated graceful shutdown, verifies persisted HP/entry count/run status/round index, restarts on the same data directory, and verifies the active-run recovery event is delivered with no duplicate entry charge.
- Active-run shutdown/restart coverage gap is closed. No runtime, combat, reward, RNG, loot, balance, or protocol changes.
- Next: audit shared-WAL recovery consistency for active dungeon records and per-player result outbox entries; confirm the target manifest, validation, fail-closed handling, and idempotent replay invariants.


## 2026-11-29 — PR #56 merged; shared-WAL target shape validation

- User confirmed CI passed. GitHub independently verified Server checks run `46270968132`, Misty Isles Quality Gate pull-request run `46270968111`, and push Quality Gate run `46270962751`; all succeeded on exact PR #56 HEAD `edd824bcec64099f785ad424845b3bc8993cc8f0`.
- PR #56 squash-merged successfully; merge commit `50e2935510254adb9c0029cd472154d43c2623c2`.
- Shared WAL now validates each configured target's expected top-level JSON shape before publishing/replaying: object stores cannot be arrays/null and array stores cannot be objects. Regression tests prove malformed journal payloads fail closed, retain the journal, and do not write targets; malformed new snapshots are rejected too.
- No gameplay, combat, reward, RNG, loot, balance, or client protocol changes.
- Follow-up outbox audit: the finalization helper previously copied any object-shaped outbox without validating its individual events; disk loading also returned a type cast after checking only the outer object. A malformed delivered record (for example, missing `deliveredAt`) could survive into a new finalization transaction and later prevent dispatch validation.
- PR #57 adds validation on both boundaries and a regression ensuring malformed prior events cause finalization to fail before any player, dungeon-run, or outbox file is written. Await exact-HEAD CI.
- Next: after PR #57 is green and merged, inspect cross-file consistency of terminal run snapshots, participant settlements, and event identity/payload mapping. Preserve combat/reward/RNG/loot/balance/protocol.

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

## 2026-11-29 — PR #58 merged; final participant snapshot audit

- PR #58 passed all three required CI workflows on exact HEAD `9d413e3308f769e799b4f493db7c2380624edc4f`: Quality Gate PR `46281157801`, Server checks PR `46281157743`, Quality Gate push `46281153624`. Squash merge: `6772e47aa0bdbe0c26ec2ffe0aab53339a544e67`.
- Terminal run validation now rejects active records with terminal results, invalid completed/aborted outcome pairings, and completed outcomes that contradict the frozen prepared encounter.
- Cross-file participant audit reviewed `dungeonLegacySettlementAdapter`, `dungeonEncounterPreparation`, start/round/lifecycle transactions, finalization, and outbox delivery. The prepared snapshot captures the fully settled detached player state for each member. Validation ties snapshot health to hpAfter, loot IDs to recipient allocation, ordered combat damage to each participant, and result event payloads to the member's exact report/text/request identity and saved replay history.
- The lifecycle atomically charges entry and stores the active run/plan, commits each round's run HP and player HP together, then commits the frozen final player snapshots, terminal run marker, and all participant result events in one WAL transaction. Existing tests cover offline group members, restart resume, idempotent retry, and each finalization write boundary.
- No reproducible mismatch was found between the participant settlement snapshots and final durable player records. No runtime code change was made.
- Next: audit reconnect delivery and client-side deduplication for per-player event isolation and at-least-once delivery after send/ack crashes. No combat, reward, RNG, loot, balance, or protocol changes without a reproduced defect.



## 2026-11-29 — reconnect delivery and client deduplication audit

- Audited the post-PR #59 mainline at 0ea972405dd719f6475c7c104f855927bbba3705.
- Verified result dispatch at initial connection, after recovered terminal finalization, and after a successful live lifecycle commit. Dispatch filters pending events by the exact authenticated player ID and uses stable ordering by creation time, then event ID.
- The transport send occurs before the durable delivered acknowledgement. A failed send leaves the event pending; an acknowledgement/WAL failure also leaves it replayable, and the recovery guard rejects stale outbox snapshots rather than overwriting recovered state.
- Verified stable event identity across prepared settlement, durable outbox payload, and explicit request replay: dungeon:legacy_<requestId>:<playerId>:combatResult. The client deduplicates by player namespace plus event ID, with persisted per-player history and an in-session fallback.
- Existing tests cover send failure, acknowledgement failure, real process interruption after send, restart replay, per-member acknowledgement isolation, reconnect delivery, client reload deduplication, separate player namespaces, malformed storage, and bounded client history.
- No reproducible delivery, identity, or client deduplication defect was found. No runtime, reward, combat, RNG, loot, balance, or protocol changes were made.
- Next audit: determine whether delivered server outbox records and terminal dungeon run records have a safe retention/compaction policy. Do not delete durable records until replay/idempotency dependencies and an explicit retention boundary are established.


## 2026-11-29 — durable dungeon retention and compaction audit

- Audited `dungeon_runs.json`, `dungeon_outbox.json`, their shared-WAL transactions, startup restoration, request replay, and the immutable prepared-encounter snapshot on main commit `4b5c97e343f270eef77ed7bcb03202482dfcfa34`.
- Both stores are append-only in the current runtime: startup validates every run but restores only active runs into the in-memory active map; no terminal-run or delivered-outbox pruning path was found.
- Terminal run records are not disposable history. `prepareDungeonRunStart` searches the entire durable run store by request ID before charging daily attempts and rejects a request already bound to a terminal run. Player-side legacy request replay history is only the latest five entries, so it cannot replace the durable request-ID tombstone. Deleting terminal runs without a permanent compact tombstone can permit an old request ID to start again after player history rolls off, risking duplicate attempt charges/rewards.
- Terminal run records also preserve `preparedEncounter`, including frozen player snapshots, rewards, reports, and per-participant result events. This is the durable source used for recovery/finalization and replay. No safe terminal-run compaction schema or replay fallback has been implemented; do not delete or strip these records.
- Delivered outbox entries duplicate immutable result-event payloads already embedded in the terminal run's `preparedEncounter.outboxEvents`. A future bounded compaction may remove a delivered outbox entry only in the same shared-WAL transaction after proving that the matching run is terminal and that the event ID, player ID, message type, and full payload exactly match its immutable prepared event. Pending events and events without that verified mirror must remain. Current code does not perform this pruning, and this audit did not change it.
- Recommended next implementation: add a pure planner plus atomic shared-WAL compaction for verified delivered outbox mirrors, with crash/recovery and mismatch tests. Keep terminal request-ID tombstones indefinitely (or introduce a separately validated permanent tombstone store before any run payload compaction). No data was deleted and no runtime/gameplay code changed in this audit.


## 2026-12-04 — terminal request replay after player-cache expiry

- The player-side replay cache is intentionally bounded to five entries. The durable terminal run retains the immutable prepared encounter and exact participant result events after outbox compaction.
- The live handler now checks the durable run store before falling back to the short player cache. Matching terminal requests resend the immutable event payloads with the original IDs; identity mismatch or missing immutable events fails closed and never recalculates combat or rewards.
- Group runtime coverage removes the cached request from both player saves before restart and confirms that the saved terminal run alone can satisfy the retry without re-settlement.
- This closes the user-visible replay gap while retaining the existing durable idempotency boundary. No gameplay or economic behavior changed. Await full CI on the exact new branch HEAD.


## 2026-12-05 — CI finding for durable replay regression

- CI at `b5d0d351f86214b12de86433cadc44e3c1866e59` failed only because the new group runtime test used boolean predicates with a helper that waits for non-`undefined` values. A boolean `false` is still non-`undefined`, so the test continued before the second result arrived and dereferenced an absent array element.
- Corrected the test to wait for the actual second event object for each participant. This preserves the intended assertion: terminal durable replay sends the original immutable event IDs to both group members after player-side replay cache removal and process restart.
- Runtime replay code was not changed in response to this test-only failure. Await full CI on the corrected exact HEAD.
