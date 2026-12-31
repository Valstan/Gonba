# Session Handoff

**Status:** IDLE
**Updated:** 2027-01-01
**Branch:** `main`
**Last released version:** `8250528` (PR #451) — автодеплой `53042808971` attempt 2 — success (5m10s); прод-health 200; `release/current` на боксе = `8250528`. Перед этим — `a5c96d5` (#450, `52990428663` attempt 6 — success), `cd07914` (#449).

---

## Текущая нитка

Ниток нет. Сессия 31.12.2026–01.01.2027 закрыла почтовые долги (D-170, issue #170) и восстановила автодеплой после переезда на бокс Sabantuy.

Сделано: **#447** (канон D-170, `.dsh-meow/` в `.gitignore`), **#448** (блокер деплоя, VK Gateway 404, D-207 — в followups), **#449** (порт KARMAN Vault 3002 → 3012), **#450** (порт GONBA 3000 → 3010: unit, vk-sync, smoke-чеки, docs), **#451** (разбор восстановления деплоя и снятие блокера). На боксе: восстановлен git-репозиторий в `/home/valstan/GONBA`, установлен `jq`, очищены 8192 closing-сессий systemd-logind, предустановлены unit-файлы/скрипты из репо.

Прод отвечает 200; отдельно остаётся нестабильность бокса (1 vCPU / 1.5 ГБ без swap, OOM-киллы жильцов) и `vkSync` — все 6 источников получают `VK Gateway HTTP 404 (wall.get)` с 20.12.

## Следующий шаг

Обязательной нитки нет — ждать задачу. По выбору (подробности — в `docs/followups/`, приоритеты там):

1. **VK Gateway 404** — `docs/followups/tech-debt.md`. Все 6 VK-источников получают `VK Gateway HTTP 404 (wall.get)`, lastSync 20.12.2026. Проверить на боксе `SARAFAN_GATEWAY_URL`/`SARAFAN_GATEWAY_KEY` (значения не печатать) и доступность `wall.get` — это не «протухли токены».
2. **D-207** — `docs/followups/in-progress.md`: отчёта по самоаудиту Бокса 1 нет; старый Бокс 1 мёртв, новый бокс доступен по SSH-алиасу `sabantuy`. Уточнить у владельца, актуален ли D-207 после переезда.
3. **Ёмкость/стабильность бокса Sabantuy** — риск для владельца и всех жильцов (9 Node-сервисов на 1.5 ГБ без swap, OOM-киллы, health/SSH периодически отваливаются). Чужие сервисы без заказа не трогать.

## Контекст

- **План:** —
- **Связанные коммиты сессии:** `fc02c36` (#447), `63eb9fe` (#448), `cd07914` (#449), `a5c96d5` (#450), `8250528` (#451). Полный разбор — [`docs/mind/runs/2026-12-31-deploy-restored-sabantuy.md`](mind/runs/2026-12-31-deploy-restored-sabantuy.md).
- **Прод:** `main = 8250528`, health 200, deploy `53042808971` attempt 2 — success. Доступ к новому боксу с машины владельца — SSH-алиас `sabantuy` (работает Git Bash ssh; системный Windows OpenSSH зависал). Локальный алиас `GONBA` всё ещё указывает на старый недоступный Бокс 1. GONBA на 3010, KARMAN на 3012. Unit-файлы и скрипты на боксе синхронизированы с репо.
- **Открытые вопросы для пользователя:** D-207; `PROMPTS_API_URL` (письмо brain 17.11 говорит «задан, 200», backlog — «не задан»); ротация SSH deploy-ключа просрочена (due 2026-11-08); ёмкость/стабильность бокса Sabantuy; VK Gateway 404.

## Не забыть (low-priority)

- `docs/followups/blockers.md` — `_Сейчас нет._`; там же записан остающийся риск ёмкости бокса. Баг systemd-logind (`closing`-сессии до 8192) может копиться снова: проверять `loginctl list-sessions --no-legend | wc -l` и `/run/systemd/transient/session-*.scope`; чистка — остановить logind, удалить `sessions/*` и stale `session-*.scope`, запустить logind. `daemon-reload` на этом боксе может занимать минуты; деплой проходит, когда unit-файлы совпадают с `/etc/systemd/system` и reload не вызывается.
- Почта/бэклог: `docs/followups/in-progress.md` — D-207, PROMPTS_API_URL, потолок tech-debt; `docs/followups/tech-debt.md` — vkSync 404 и прочее.
- D-170 внесён в `AGENTS.md` и `mailbox/README.md`; ответ brain — `mailbox/to-brain/2026-12-31-d170-canon-applied-and-issue-170-closed.md`; следующий квартальный самоосмотр — 03.02.2027.
- `.dsh-meow/` в `.gitignore` (PR #447); локальный memory-store не коммитить.
- Чужие сервисы на боксе — не наша юрисдикция; без заказа не трогать.

---

> Sticky note — сессия закрыта 01.01.2027: почтовые долги закрыты, автодеплой на Sabantuy восстановлен и зелёный (`8250528`), прод-health 200. Следующий фокус по выбору — VK Gateway 404 или стабильность бокса; нитка не открыта (`IDLE`).
