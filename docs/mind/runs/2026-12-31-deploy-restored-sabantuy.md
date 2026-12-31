# 31.12.2026 — автодеплой GONBA на новом боксе Sabantuy восстановлен

**Тип:** инцидент / инфраструктура (не новая фича)
**Обоснование типа:** чинится уже сломанный прод-путь; по слову владельца «найди пути доступа в других репо и сделай всё как надо». Архитектурных развилок нет — каждый шаг подтверждён логом.
**Промт:** устный (владелец) + mailbox 2026-12-24
**Ветка / PR:** `fix/vault-base-port-3012` / #449, `fix/prod-port-3010` / #450, `docs/deploy-restored-sabantuy` / этот разбор

## 1. Поднятый опыт
- `docs/followups/blockers.md` — блокер автодеплоя (runs 50652451371, 52958104202, 52963411367).
- `docs/PROJECT.md`, `docs/PROJECT_STATE.md` — как устроен деплой, unit, 3010/3000.
- `../brain_matrica/docs/INFRA_BOXES.md` — после 20.12 все жильцы Бокса 1 переехали на бокс Sabantuy; SSH alias `sabantuy` (порт 49338) — путь доступа к новому боксу; у него 1 vCPU / 1.5 ГБ без swap.
- `../brain_matrica/adr/0014…`, письмо brain 2026-12-24 — D-170 (поправка канона в PR #447).
- `scripts/pull-secrets-from-vault.sh`, `deploy-prod.yml` — почему деплой ждал старые адреса.

## 2. Разведка: цепочка отказов и исправлений
1. **Нет `.git` в `/home/valstan/GONBA`** (после перевода деплоя на новый бокс 20.12): шаг «Pull latest main on prod» → `fatal: not a git repository`. Восстановлено: `git init -b main`, fetch `main`, checkout (= 63eb9fe), `.git/info/exclude` для `releases/` и старого `web/scripts/_reorg-vkclub.ts`.
2. **Нет `jq`** на боксе → `[vault] jq не установлен на боксе`, шаг доставки секретов падал. Установлен `jq 1.7.1` (Ubuntu 24.04, apt).
3. **КАРМАН слушает `127.0.0.1:3012`**, а оба скрипта ходили на 3002 → мягкий пропуск доставки. Исправлено в PR #449 (дефолт `KARMAN_VAULT_BASE` 3012 в `pull-secrets-from-vault.sh` и `provision-prompts-token.sh`, note в AGENTS).
4. **Порт GONBA на новом боксе — 3010** (3000 занят жильцом Sabantuy). А unit ставил `PORT=3000`, таймер `gonba-vk-sync.service` и smoke-чеки деплоя стучались на 3000. Исправлено в PR #450 (`deploy/systemd/gonba.service`, `deploy/systemd/gonba-vk-sync.service`, `deploy-prod.yml`, `docs/PROJECT.md`, `docs/PROJECT_STATE.md`).
5. **`systemctl daemon-reload` занимал 166–241 с** → деплой падал по таймауту на `sudo systemctl daemon-reload`. Причина: systemd-logind накопил 8192 сессий в состоянии closing (`Maximum number of sessions (8192) reached`, `/run/systemd/transient` — 8200 session-*.scope). Похоже на баг systemd-logind (systemd#26744, Coolify #9148): `loginctl terminate-session` их не удаляет. Очищено: logind остановлен, `/run/systemd/sessions/*` и `/run/systemd/transient/session-*.scope` удалены (8191 stale), logind запущен. Кроме того, все unit-файлы и скрипты из репо предустановлены на бокс, чтобы деплой не вызывал повторный reload.
6. **Бокс флапает**: 1 vCPU / 1.5 ГБ без swap, 9 Node-жильцов, OOM-kills (`gonba` status=9/KILL, NRestarts 69; `dkmalmyzh` restart counter > 1900). Периодически health 000/502, SSH banner timeout. Это роняло попытки: attempt 3 — гейт миграций (SSH 255), attempt 4 — public CDN smoke (curl 28), attempt 5 — scp (Connection closed). **Attempt 6 — success** (4m37s): ship, local `/api/health` 3010=200, public CDN, контент-маркер.

## 3. Совет
Не собирался: инцидент, решение каждого шага продиктовано логом/апстримом; критик — сверка результата с логом прогона.

## 4. План
- Файлы: `scripts/pull-secrets-from-vault.sh`, `scripts/provision-prompts-token.sh`, `AGENTS.md`, `deploy/systemd/gonba.service`, `deploy/systemd/gonba-vk-sync.service`, `.github/workflows/deploy-prod.yml`, `docs/PROJECT.md`, `docs/PROJECT_STATE.md`, этот разбор, `docs/followups/blockers.md` (снятие блокера).
- Критерий «план выполнен»: свежий автодеплой на `main` — success; прод health 200; local health 3010=200; release `current` = последний main.
- Что НЕ делаем: не трогаем чужие сервисы/проекты, не ребутим бокс, не меняем прод-данные.

## 5. Программист
- PR #449 (`cd07914`): дефолт KARMAN_VAULT_BASE 3002 → 3012.
- PR #450 (`a5c96d5`): порт GONBA на Sabantuy 3010 (unit, vk-sync timer, smoke-чеки, docs).
- Инфраструктура бокса: git-репо, jq, чистка session leak, предустановка unit/скриптов, ручной перевод unit на 3010 до мержа (чтобы OOM-restart не поднял сервис в 3000).

## 6. Критик
- По делу: шаги не меняют публичного поведения, кроме корректного порта 3010; в diff только инфраструктурные адреса и docs.
- По плану: выполнен — attempt 6 success; `release/current` = a5c96d5, git HEAD бокса = a5c96d5, GONBA active on 3010, health 200.

## 7. Тестер (стенд)
- Запущено: CI `web-quality` на PR #449 и #450 — success; deploy 52990428663 attempt 6 — success (4m37s); публичный `/api/health` — 200; SSH `readlink current` = a5c96d5; `curl 127.0.0.1:3010/api/health` = 200.
- Ситуация: бокс периодически 000/502 — отдельный риск ёмкости (9 жильцов на 1.5 ГБ), не устранён нашими средствами.

## 8. Приёмка
- Гейты: локальные typecheck/lint (exit 0), CI success, deploy success, health 200.
- Остаётся владельцу: ёмкость/стабильность бокса Sabantuy (OOM-шторм у жильцов); `VK Gateway HTTP 404` (см. tech-debt).

## 9. Что ушло в опыт
- AGENTS.md — порт КАРМАНа 3012 и note про D-170 (PR #447/#449).
- docs/PROJECT.md, docs/PROJECT_STATE.md — порт прода 3010.
- mailbox/to-brain/2026-12-31-d170-canon-applied-and-issue-170-closed.md.

## 10. Что изменилось в линзе/реестре
- Линза: порт прод-прокси указан 3010 (PR #450); новых модулей/ролей нет.
