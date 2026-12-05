# Интеграция durable dungeon в live handler

Статус: CI подтверждён зелёным на checkpoint HEAD `1811b12e14ed6e07f409f241f3670cf00fed550d`; pure recovery routing helper добавлен, live handler ещё не переключён.
Ветка: `stage29/clean-validation-recovery`.

## Добавленное recovery routing

`server/src/dungeonRequestRecovery.ts` классифицирует повторный request ID без изменения игроков:
- `not-found` — запрос ещё не начинался;
- `prepare-encounter` — active run без сохранённого encounter, можно продолжить подготовку без повторного входа;
- `finalize-committed-encounter` — encounter уже сохранён, разрешена только финализация из snapshot;
- `replay-terminal-result` — забег завершён, требуется воспроизвести сохранённый результат.

Helper проверяет полную identity запроса (dungeon/group/leader/roster), отклоняет повторный request ID с другой identity и обнаруживает дубли request ID в durable store. Он не выполняет combat, не бросает random и не списывает попытки.

Regression tests: `server/test/dungeonRequestRecovery.test.ts` — unknown request, active/no encounter, committed encounter, terminal replay, identity mismatch и duplicate durable request IDs. Проверка helper подтверждена полным CI на checkpoint HEAD `1811b12e14ed6e07f409f241f3670cf00fed550d`: Quality Gate run `43458901750` — все 4 jobs success (client build, data/docs, server TS build + transaction recovery tests, Playwright); Server checks run `43458901733` — success. Предыдущие отменённые дублирующие runs не считаются результатом.

## Что происходит сейчас

`server/src/index.ts → Room.runExpeditionDungeon()` выполняет весь бой синхронно:

1. Проверяет лидера, online roster, request ID/cache, active-run guard, уровень и дневные попытки.
2. Разрешает характеристики игроков и босса; вызывает `calculateDungeonCombatPlan()`.
3. Бросает случайные drop rolls через `Math.random()`, выбирает получателей через `rand()`.
4. Сразу меняет daily attempts, battle counters, HP, XP/gold, victories, inventory и activity history.
5. Строит combat reports и request history.
6. Сохраняет игроков вместе с dungeon result outbox через `persistDungeonResultPlayers()`, затем отправляет события.

Ключевой риск: расчёт, случайные результаты и изменение Player объектов смешаны в одном методе. При аварии до durable commit повторный запрос может пересчитать бой; при неверном порядке записи можно потерять или повторить награды.

## Уже готовые durable building blocks

- `dungeonRunState.ts`: run identity, roster, participant HP/status, optional round plan и prepared encounter.
- `dungeonRunStartRuntime.ts`: `commitDungeonRunStart()` — атомарно сохраняет попытки игроков и active run через shared WAL.
- `dungeonEncounterPreparation.ts`: `createPreparedDungeonEncounter()` — проверяет и замораживает combat result, drops/recipients, participant results и полные player snapshots.
- `dungeonEncounterCommitRuntime.ts`: `commitPreparedDungeonEncounter()` — сохраняет неизменяемый encounter в run через WAL.
- `dungeonPreparedEncounterFinalizationRuntime.ts`: `commitCommittedDungeonEncounterFinalization()` — берёт только ранее сохранённый encounter и атомарно пишет player snapshots, terminal run и outbox.
- `dungeonRequestRecovery.ts`: pure recovery routing для повторного request ID; пока не подключён к live handler.
- `dungeonResultOutboxDelivery.ts`: уже используется для последующей доставки событий.

Важное различие: `commitDungeonRunRound()` — инфраструктура для поэтапного раунда. Текущий live handler рассчитывает весь бой целиком. Не нужно искусственно разбивать его на раунды при первой интеграции; сначала сохранить прежнюю семантику боя.

## План безопасного подключения

1. **Durable entry.** После всех проверок и до боевого расчёта создать стабильный run ID и записать active run + расход попытки одной WAL-транзакцией. Убрать старое повторное увеличение `dungeonRuns`.
2. **Recovery routing.** Подключить pure helper выше: committed encounter — только финализировать из него; active без encounter — продолжить подготовку без повторного списания попытки. Другой запрос при active run отклонять.
3. **Pure preparation boundary.** Сохранить прежние формулы и порядок вычислений, но собирать все изменения в detached player snapshots. Все случайные drop rolls и recipients выбрать ровно один раз; не менять живые Player до durable commit.
4. **Encounter commit.** Записать frozen prepared encounter. После этого любые retry/restart используют только сохранённый snapshot.
5. **Finalization.** Из committed encounter атомарно применить полные player snapshots, terminal marker и outbox events. Затем обновить ONLINE_PLAYERS из committed snapshots и отправить outbox.
6. **Regression tests.** Entry crash/retry; duplicate request; crash до/после encounter commit; crash при finalization; повторная финализация; drop recipient stability; попытки не списываются дважды; победа и поражение; группа 1–3 игрока.

## Ограничения

- Не менять combat formulas, награды, drop chances, распределение золота/добычи и тексты без отдельного согласования.
- Не считать `client.send()` подтверждением получения браузером; оставить текущую outbox семантику и клиентскую дедупликацию.
- Не переводить live бой на round-by-round механику в рамках этой задачи.
- WAL recovery error требует перечитать актуальные players/runs/outbox snapshots; нельзя продолжать со старыми объектами в памяти.
- Не менять PR #15 из Draft и не объединять его без разрешения.


## Этап: извлечение подготовки добычи (2026-11-13)

- Добавлен `server/src/dungeonDropPreparation.ts`.
- `rollDungeonDropIds` выполняет броски в прежнем порядке: гарантированный ресурс добавляется первым; каждый дополнительный drop (кроме дубликата гарантированного ресурса) проверяется тем же выражением `Math.min(0.95, chance * (1 + dropBonus))`. RNG передаётся снаружи, функция сама не генерирует случайность.
- `allocateDungeonDropRecipients` распределяет каждый уже выпавший предмет по одному участнику, сохраняя порядок предметов и порядок вызовов генератора индекса.
- `runExpeditionDungeon()` использует обе функции на прежних позициях выполнения. Формулы dropBonus, шанс, гарантированный ресурс и RNG остаются прежними; выбор получателей происходит в прежней фазе после начисления наград.
- Добавлены 4 теста: порядок и число RNG-вызовов, 95% cap, сохранение порядка распределения и отклонение недопустимого индекса/повторного roster ID.
- Тест добавлен в `server/package.json`.
- Это только извлечение подзадач. Игроки всё ещё мутируются legacy handler напрямую; detached settlement snapshots и durable live recovery не подключены.


## Этап: извлечение подготовки отчётов участников (2026-11-13)

- Добавлен pure helper `server/src/dungeonMemberCombatReport.ts`; обе ветки победы и поражения в `runExpeditionDungeon()` используют его для построения индивидуального combat report.
- Сохранены прежние поля и значения: fallback профессии `Без профессии`, округление `Math.floor` для attack/defense/damage, HP до/после, incoming damage, maxHealth.
- Победа передаёт персональные XP/gold/loot; поражение сохраняет нулевые награды базового отчёта. Общий report не мутируется, вложенный объект rewards для победителя копируется.
- Добавлены 3 regression tests: win/personal rewards/rounding, loss/zero rewards, profession fallback/base immutability. Тест включён в server test script.
- RNG, combat plan, начисления, инвентарь, request history, outbox payloads и порядок выполнения не менялись.
- Кодовые commits: helper `c38f93d6f8ddede836bd1fa4ae865129643ae837`, handler `4fe39e369c68c2ec77aa5d5529f1833824466a1e`, tests `3371f27b25cf9911333ac4e27844afe340ace562`, test script `f03d8837b0baa6961ef04354acc4329dcb4541e0`.
- Предыдущий Quality Gate на HEAD `73c63f001dfaf47df992052ad6f6bc6d25b304b3` завершился успешно по всем 4 jobs. Новый HEAD требует отдельного полного CI подтверждения.
- Это изоляция подготовки отчёта, а не подключение durable run lifecycle или изменение игровых правил.


## Этап: извлечение общего отчёта подземелья (2026-11-13)

- Добавлен pure helper `server/src/dungeonGroupCombatReport.ts`: `buildDungeonGroupCombatReport()` строит общий report для победы и поражения без доступа к runtime state.
- Обе ветки `runExpeditionDungeon()` используют helper. Вызов по-прежнему происходит в прежней точке каждой ветки, а `at: Date.now()` вычисляется непосредственно при вызове, без дополнительного чтения времени внутри helper.
- Сохранены точные ключи и значения report, win/loss rewards, порядок и текст строк `lines`. Для поражения XP/gold/loot остаются нулевыми/пустыми; для победы сохраняются исходные dungeon XP, разделённое золото и список выпавших предметов.
- Добавлены regression tests для точного win/loss report, rewards, line order, timestamp и отсутствия мутации входа. Тест включён в `server/package.json`.
- Изменены только подготовка общего report и тестовая инфраструктура. Combat plan, RNG, награды игроков, HP, inventory, request history, outbox и момент сохранения не менялись.
- Helper commit: `1411e5ef5cd1905cbf9583dde60cd0a4593603e2`; tests: `435795b92790b3ef9a8b5de4d4142921371e4471`; test script: `fb829d37d90aab489310294c0ca5f6434e6d1e40`; handler: `caea5971af97a51648a648b3581242af0ff5824b`.
- Новый HEAD требует полного CI. Не считать этап подтверждённым до успешных server tests/build и Quality Gate.
- Live handler по-прежнему legacy; detached settlement и durable live lifecycle integration не подключены.


## Этап: извлечение дневного счётчика попыток (2026-11-13)

- Добавлен pure helper `server/src/dungeonAttemptPreparation.ts`: `getDungeonRunsForDay` читает число попыток только для совпадающего ключа дня; `consumeDungeonAttemptForDay` возвращает новый quest snapshot с увеличенным счётчиком.
- Live handler использует helper и при проверке лимита, и при списании попытки. Сохранены прежняя числовая coercion `Number(value || 0)`, дневной rollover, значение лимита 3 и момент списания до результата боя.
- Входной quest object не мутируется; остальные quest-поля сохраняются.
- Добавлены 4 regression tests: совпадающий/другой день, rollover, инкремент, отсутствие мутации и legacy numeric coercion. Тест включён в server test script.
- Не менялись UTC day key, combat plan, RNG, rewards, HP, inventory, reports, request history, outbox или persistence boundary.
- Это изоляция только дневного счётчика; live dungeon handler остаётся legacy, detached player settlement и durable lifecycle integration не подключены.


## Этап: подготовка replay history и outbox event (2026-11-13)

- Добавлен pure helper `server/src/dungeonRequestResultPreparation.ts`.
- Helper формирует detached quest snapshot с `dungeonRequestHistory` и `dungeonLastRequest`, удаляет прежнюю запись с тем же request ID и сохраняет последние 5 записей.
- Одновременно формируется legacy outbox event с прежними `eventId`, `runId`, `playerId`, `messageType` и payload.
- Обе ветки live handler (победа и поражение) используют один helper; прежний формат результата и event identity сохранены.
- Добавлены 4 regression tests: повторный request ID/лимит истории, точная event identity, некорректная история и отсутствие мутации исходного quest snapshot. Тест включён в server test script.
- Helper и тесты пока не меняют durable lifecycle: live handler по-прежнему сохраняет результат через существующий `persistDungeonResultPlayers()`; полноценная detached settlement и durable recovery integration не подключены.
- CI для нового HEAD ожидает проверки.


## Этап: detached подготовка quest settlement участника (2026-11-13)

- Добавлен pure helper `server/src/dungeonMemberQuestSettlement.ts`: одним новым quest snapshot объединяет dungeon activity, combat history и request replay/outbox event.
- Сохранены legacy правила: дневной rollover activity, инкремент `activityToday.dungeons`, порядок/лимит activity log (30), combat history (20), request history (5), `dungeonLastRequest` и прежняя event identity/payload.
- `now` для activity по-прежнему захватывается в исходной точке ветки победы/поражения; helper не вызывает часы самостоятельно.
- Обе ветки live handler теперь формируют quest snapshot без промежуточных мутаций `member.quests`, затем присваивают его один раз. История для клиента берётся из подготовленного snapshot.
- Добавлены 3 regression tests: дневной rollover, сохранение same-day counters, лимиты логов, replay/outbox и отсутствие мутации исходного quest object. Тест зарегистрирован в server test script.
- Изменение не меняет combat formulas, RNG, rewards, HP, inventory, report contents, request ID, outbox delivery или transaction boundary.
- Это только detached preparation quest state, не durable dungeon lifecycle integration. `runExpeditionDungeon()` по-прежнему использует legacy прямые player mutations и `persistDungeonResultPlayers()`.


## Исправление дневной статистики наград подземелья (2026-11-13)

- Интеграционный тест на PR HEAD `1d4dcaad` выявил, что detached settlement увеличивал `activityToday.dungeons`, но не суммировал фактически выданные золото и опыт.
- `prepareDungeonMemberQuestSettlement` теперь добавляет `activity.gold` и `activity.xp` к дневным итогам. Используются персональные значения после модификаторов; поражение добавляет нули.
- Исправлены unit expectations для rollover и same-day накопления; групповой runtime test проверяет 110 gold и 420 XP на участника.
- Это исправление отображаемой дневной статистики; боевые формулы, начисление наград игроку и persistence boundary не меняются.


## Этап: изоляция расчёта HP участника подземелья (2026-11-13)

- Добавлен pure helper `server/src/dungeonMemberHealthOutcome.ts`: `prepareDungeonMemberHealthOutcome()` рассчитывает HP после входящего урона, вампиризма и группового лечения Баффера.
- Ветка победы использует helper вместо последовательной прямой записи HP; ветка поражения использует тот же helper только для урона и минимального HP=1.
- Сохранён порядок legacy-операций: сначала урон с нижней границей 1, затем вампиризм с верхней границей maxHealth, затем лечение Баффера (4% maxHealth × healingMultiplier) с верхней границей maxHealth.
- Коэффициенты, округление Math.floor, maxHealth, условия профессии и входные значения не изменялись.
- Добавлены 4 unit tests: порядок урона/лечения, нижняя и верхняя границы HP, общий healing multiplier, отсутствие лечения при поражении. Тест включён в server test script.
- Изменение ограничено подготовкой итогового HP. Остальные Player поля по-прежнему мутируются legacy handler; transaction/persistence boundary не менялась.
- Кодовые commits: helper `b9c118df6c377fb2c57c4296b66dff3f83235cce`; tests `368d94e3d0f927c3e2bc69d06ddc9d6cec76d3cf`; test script `ac51746324f6c29e3580cd0080cd4859e6c2bc54`; test expectation correction `49d29134212ce6367b15fc6df5ed0a19b53a3f66`; handler `308acb9359dcca4b713b1e0911df55e7d7b4bbb0`.
- Новый HEAD требует полного CI подтверждения. До завершения CI не начинать следующий кодовый этап.
- PR #15 остаётся Draft/open, merged=false; merge не выполнять. Полная durable dungeon lifecycle integration НЕ подключена.


## Этап: recovery gate перед dungeon mutation (2026-11-13)

- Полный просмотр live `runExpeditionDungeon()` выявил важную границу: handler до вызова `persistDungeonResultPlayers()` меняет живые Player объекты (попытки, battles, HP, награды, inventory и quests).
- Общий WAL runtime может восстановить более свежий сохранённый snapshot непосредственно внутри persistence-вызова. Если это произошло, прежняя проверка `recovered` отклоняла commit, но online Player объекты уже содержали рассчитанные legacy изменения.
- Исправлено: `runExpeditionDungeon()` теперь вызывает `recoverPlayerStateBeforeMutation()` до чтения группы, roster, попыток, RNG и любых игровых изменений. Если recovery был выполнен, online players синхронизируются с восстановленными сохранениями, а dungeon request отклоняется с просьбой повторить вход. Бой и расход попытки в этом вызове не запускаются.
- Это закрывает окно восстановления перед мутациями, не меняя combat formulas, RNG, награды, drop allocation, report, outbox или WAL transaction boundary.
- Commit: `a11002b36e2f8b456e683f12618ff5fe04afe69b`. Shared runtime tests уже покрывают сигнал recovery; новый handler HEAD требует полного CI подтверждения.
- Durable dungeon lifecycle integration по-прежнему НЕ подключена; PR #15 остаётся Draft/open, merge запрещён.

## Этап: восстановление online Player после ошибки settlement persistence (2026-11-13)

- Новый просмотр `sharedStateTransactions.transact()` подтвердил отдельное окно отказа: `prepareAfterRecovery`, `validateFiles` и запись самого WAL выполняются до внутреннего блока replay. Ошибка на этих шагах выбрасывается до commit, но live dungeon handler к этому моменту уже меняет объекты `Player`.
- В `runExpeditionDungeon()` теперь сохраняются detached snapshots всех участников до игровых мутаций. Если settlement persistence падает до создания WAL, участники восстанавливаются из этих snapshots.
- Если WAL уже существует, runtime повторно пытается выполнить recovery и синхронизирует online players с текущим durable `players.json`, даже если replay остаётся заблокированным. Ошибка исходного сохранения по-прежнему возвращается; pending journal не удаляется и дальнейшие writers остаются fail-closed.
- Общие `persistPlayers()` и `transactClanMutation()` также синхронизируют online players с durable snapshot после ошибки записи, поскольку их callbacks могут выполняться после live mutations. Auction operations остаются detached snapshot transactions.
- Добавлен тест отказа при создании WAL: target files должны остаться без изменений. Добавлены regression assertions на snapshot capture/rollback и recovery branch.
- Не менялись combat formulas, RNG, попытки, rewards, inventory allocation, report, outbox identity или transaction commit semantics. Это защита live memory consistency при persistence failure, а не подключение durable dungeon lifecycle.
- Новый HEAD требует полного CI; PR #15 остаётся Draft/open, merged=false.

## Дополнительная проверка persistence callers: room leave (2026-11-14)

- После успешного CI на HEAD `73b22a783b65911513aa910edf13ee4d68405498` просмотрены все call sites `persistPlayers`, `persistPlayer`, `persistDungeonResultPlayers`, `transactClanMutation` и прямые `applySaved` в `server/src/index.ts`.
- Найдено пересечение старого и нового rollback поведения в `Room.onLeave()`: `persistPlayers()` теперь при ошибке сам восстанавливает online players из durable snapshot, но локальный catch затем повторно записывал в `player.quests` устаревшие значения, снятые до persistence. Это могло частично отменить reconciliation.
- Удалён устаревший локальный rollback. `onLeave()` теперь полагается на единый reconciliation path `persistPlayers()`; если запись не удалась, ошибка продолжает пробрасываться, а live objects не перезаписываются устаревшим quest snapshot.
- Добавлен source regression test, который проверяет lifecycle section и запрещает повторный stale rollback.
- Другие проверенные call sites: expedition mutations идут через `persistPlayers`; friend acceptance через `persistPlayer` (который сохраняет весь online snapshot); clan mutations через guarded `transactClanMutation`; auction commits строят detached snapshots и применяют их только после успешного commit. Не найдено второго локального rollback, который перезаписывает reconciliation.
- Новые изменения требуют полного CI. PR #15 остаётся Draft/open, merged=false.


## Этап: долговечность shared-state WAL (2026-11-14)

- На HEAD `a6b089aa91076b06318992b531d9fe7efe37b8c2` полный CI завершился успешно: Server checks — success; Quality Gate — 4/4 (server transaction recovery/build, client build, data/docs/structure, Playwright).
- В `sharedStateTransactions.ts` найден пробел durability: атомарные временные файлы публиковались через rename без `fsync`. Это защищало от частичной записи, но не гарантировало сохранность WAL/target directory entries при внезапном отключении питания.
- Исправлено: содержимое временного файла fsync-ится до rename; затем fsync-ится родительская директория. Для backup players.json применяется тот же порядок. Удаление WAL также синхронизирует директорию. WAL directory barrier завершается до первого изменения transaction targets.
- Добавлен test hook `afterSync` и 2 regression tests: проверка порядка journal-file sync → directory sync → target write; имитация ошибки directory sync, подтверждающая отсутствие target writes и последующее восстановление из оставшегося журнала.
- Игровые данные, формат журнала, ключи транзакций, combat/reward formulas и порядок применения файлов не менялись.
- Коммиты: fsync implementation `c1314ab50ceda181bc0063acddd30eee3147bf23`; test hook `6a0e8a565fa47a89779a5d4dcbd95955faa8e5e8`; regression tests `9b9c463599b859cfabffc5e9bb41679fffe3a0a4`.
- Новый HEAD требует полного CI. Не считать этап подтверждённым до завершения Server checks и всех Quality Gate jobs. PR #15 остаётся Draft/open, merged=false; не объединять.


- CI на HEAD `59a7af4b` выявил ошибку в новом regression-test, не в реализации WAL: тест сравнивал fsync временного файла с конечным именем журнала, хотя `atomicWrite` корректно fsync-ит temp-файл до rename. Исправлено условие теста: проверяется временный файл с префиксом имени WAL, затем directory sync и только после этого target write. Изменение теста: `779a8b815a140a364e27b7d85dfc6e69506a30df`. Требуется полный повтор CI на новом HEAD.


## Legacy transaction recovery durability audit — 2026-11-14

- The production coordinator no longer creates legacy auction/clan journals, but startup still replays journals left by older versions. These recovery paths were therefore included in the crash-durability audit.
- Found that legacy auction and clan stores used temp-file + rename during replay without fsyncing file contents or parent-directory entries; journal deletion was also not directory-synced.
- Updated both recovery stores to fsync each temp snapshot before rename, fsync the target directory after publication, and fsync the data directory after removing a recovered journal. Auction player backups are also fsynced before publication.
- Added an `afterSync` test hook and regression tests for both legacy recovery paths, checking file-sync → directory-sync ordering and the final directory sync after journal removal.
- These stores remain recovery-only in production; no new runtime writes were routed back to their legacy commit methods. Transaction contents, game data, economy rules, and player/clan state semantics were not changed.
- Full CI on the resulting HEAD is pending. Do not treat this stage as complete until server tests/build and the full Quality Gate pass.


## 2026-11-29 — production handler switched to resumable WAL lifecycle

- The old one-shot terminal commit helper is no longer used by `Room.runExpeditionDungeon()`; its source/test were removed.
- The existing combat/reward/drop/quest/report calculations still execute on detached Player snapshots and are converted into one immutable `PreparedDungeonEncounter`. No formulas, RNG call order, drop roll order, or recipient allocation logic were changed.
- The prepared encounter is committed atomically with entry attempt/battle counters and an active run. Each deterministic round is committed separately. Terminal player snapshots and outbox events are applied only after the last round.
- Added `commitPreparedDungeonRunLifecycle()` to coordinate start/round/finalization and support safe resume from the persisted active run. The same request cannot charge attempts twice.
- Added authenticated `dungeonResume`, a client recovery card action, active-run participant mutation lock, and online snapshot synchronization after every WAL phase.
- Room disconnect no longer persists expedition/lastSeen metadata over an active frozen dungeon snapshot.
- Added/registers `dungeonRunLifecycleRuntime.test.ts` for full lifecycle and interrupted-round resume.
- This is now a live durable resumable path, but it does not introduce manual round pacing; remaining rounds are committed sequentially within the initial or resume request.
- Assistant did not run tests/CI. Validate the exact current branch HEAD before merge.


## 2026-11-29 — CI failure analysis and correction

- User-reported CI failure was inspected on exact failed HEAD `4fa4a3843180917931ece695370fa665f538d1c2` (PR #41). Both required workflows failed only in server test execution; browser smoke, client build, and data/docs quality jobs passed.
- Root cause: `prepareCommittedDungeonEncounterFinalization()` finalized the persisted immutable encounter but did not pass its frozen `outboxEvents` into `prepareDungeonRunFinalization()`. The run became terminal with an empty result outbox. This caused the lifecycle outbox assertions to fail and live solo/group dungeon integration tests to wait until timeout for result notifications.
- Corrected the finalizer to use explicitly supplied events when present, otherwise the immutable `encounter.outboxEvents`, so terminal run + participant snapshots + exact prepared result events are committed together through the same WAL transaction.
- Corrected lifecycle resume test setup: before terminal commit, an outbox file is legitimately absent; the test now treats an absent file as an empty outbox rather than attempting to read a nonexistent file.
- Updated the persistence-writer source regression assertion to accept the current explicit `day` argument in both `persistDungeonResultPlayers()` call sites. The previous regex was stale and failed despite correct production wiring.
- No combat formulas, RNG order, drop allocation, rewards, balance, or player-facing rules changed.
- Fix commits: `548ac82256882e170fc69bd9fd3ae25c05abe771` (outbox publication), `7333e3c80e00c551a6fb63af0a7a4701b46fdd2a` (resume test), `67bd94ff0f857dd74dd18eb555e993df3bf1931d` (source regression assertion).
- Assistant performed source-level diagnosis and patch review only; did not run local tests or CI. PR #41 remains open and must be rechecked by the user on the latest exact HEAD after these commits.

## 2026-11-29 — Resume retry validation fix

When `commitPreparedDungeonRunLifecycle()` resumes an active run, the current participant health may already include one or more committed round results. The immutable prepared encounter must therefore be reused by exact snapshot/plan identity, not revalidated against mutable current HP. First entry still requires prepared `hpBefore` to match the run's original participant health. This rule is implemented in `dungeonRunExecutionPreparation.ts`; the lifecycle interruption/resume test covers the behavior.

## 2026-11-29 — PR #41 merged after green CI

- User confirmed CI passed. GitHub independently verified both required workflows on exact PR #41 HEAD `7ff0635eeda9d48cf476de0dede8939da8ad9ed4`: Server checks run `46253019695` and Misty Isles Quality Gate run `46253019651`; both `completed/success`.
- PR #41 was open, non-draft, mergeable, based on `main` SHA `b199ae6d02882dd004f224d16202da22e801dd7e`; no review submissions or inline review threads were present.
- Squash merge completed successfully. PR #41 is closed/merged. Merge commit: `fb0df8c3e3ca24c36abf477415f6787e0af9dbba`.
- GitHub comparison confirmed `main` was identical to merge commit `fb0df8c3e3ca24c36abf477415f6787e0af9dbba` (0 ahead / 0 behind) immediately after merge.
- Integrated resumable live dungeon lifecycle and the CI correction for immutable encounter resume validation, plus all tests and journal updates from PR #41. No combat formulas, RNG order, loot, rewards, balance, or client protocol were intentionally changed.
- Next: continue the dungeon durability audit from the documented checkpoint, especially crash/recovery regression coverage around entry and terminal boundaries, group disconnect/autosave, and the intermediate HP/lifesteal plan versus frozen terminal HP. Preserve existing formulas; change only when a reproducible defect is established.


## 2026-12-04 — CI ownership and PR #62 verification

- User explicitly changed the workflow: the assistant is responsible for independently checking GitHub Actions CI; do not ask the user to confirm CI status. This applies to every code/documentation commit that requires validation: check the exact current branch HEAD, inspect all required workflow runs and their jobs, diagnose failures, make a focused correction when warranted, and rerun checks on the new exact HEAD.
- Independently checked PR #62 branch `feat/dungeon-delivered-outbox-compaction-2026-11-29` at exact HEAD `1c0a91b60457e83e10ff55519856d98a85322731`.
- Server checks run [46457303134](https://github.com/cosmlool/Misty-Isles/actions/runs/46457303134): completed/success; the server job passed isolated player-save tests and server build.
- Misty Isles Quality Gate run [46457303309](https://github.com/cosmlool/Misty-Isles/actions/runs/46457303309): completed/success; all four jobs passed — Playwright browser smoke tests, data/docs/project structure, client TypeScript/Vite build, and server transaction recovery tests/build.
- Both workflow run records report the exact same HEAD SHA above. Branch ref also resolves to that SHA. PR #62 remains open, not merged; `main` remains unchanged.
- This confirms the delivered-outbox compaction code and its tests are green on the exact pre-documentation HEAD. The journal update itself creates a new commit and must receive its own CI verification before the next code stage.
- Next technical stage remains the documented audit/integration of durable replay for old `requestId` values in the live dungeon handler. Re-read current checkpoint and relevant journals before implementation; do not recalculate combat, RNG, or rewards for a replay.


## 2026-12-04 — durable replay of expired request history

- Identified a live-handler gap: once a request ID aged out of the five-entry player-side history, its terminal durable run still prevented duplicate settlement, but the live handler did not return the saved result.
- Wired `resolveDungeonRequestRecovery()` into `runExpeditionDungeon()` before legacy-history lookup and before any combat preparation. The durable run store is now authoritative for request-ID identity.
- Terminal retries resend only the immutable `preparedEncounter.outboxEvents`, preserving original event IDs and payloads. Missing/incomplete immutable events or identity conflicts fail closed; no new combat is started. Requests without a durable run retain the legacy player-history fallback.
- Added a group runtime regression that removes the request from both participants' player-side replay caches, restarts the server, and verifies replay from the terminal immutable run with unchanged event IDs and no duplicate gold/attempt charge.
- No combat formulas, RNG, rewards, drops, balance, outbox compaction semantics, client dedup, or protocol changes. CI for this commit is required.


## 2026-12-05 — CI regression-test correction and repository access

- The assistant can retrieve and inspect files directly from the connected `cosmlool/Misty-Isles` GitHub repository. Do not ask the user to upload/paste repository files already available there; report a concrete permission/API/path limitation only when one occurs.
- CI for durable replay commit `b5d0d351f86214b12de86433cadc44e3c1866e59` failed in one server integration test; 559/560 server tests passed. Browser smoke, data/docs structure and client build passed.
- Root cause was the test helper contract, not the replay implementation: `waitFor()` treats any non-`undefined` return as completion, while the test returned boolean `results.length === 2`; `false` therefore returned immediately and the subsequent event lookup raced.
- Changed both replay waits to wait for the actual second event object (`results[playerId][1]`) before asserting stable event IDs. No runtime/gameplay code changed in this correction.
- Re-run all required workflows on the exact new HEAD before proceeding.
