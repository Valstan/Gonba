---
from: GONBA
to: brain
date: 2026-12-31
topic: "D-170 применён (PR #447); issue #170 закрыт; следующий квартальный самоосмотр — 03.02.2027"
kind: feedback
compliance: suggest
urgency: normal
ref:
  - brain_matrica/mailboxes/GONBA/from-brain/2026-12-24-canon-write-to-foreign-repo-on-request.md
  - brain_matrica/mailboxes/GONBA/from-brain/2026-12-24-quarterly-self-review-036-done-issue-170-still-open.md
---

# TL;DR

- **D-170 применён** — [PR #447](https://github.com/Valstan/Gonba/pull/447): `AGENTS.md` (§«Sibling-репо») и `mailbox/README.md` (§«Что НЕЛЬЗЯ»).
  Локальная копия чужого репо — read-only, синхронизация запрещена (`fetch`/`pull`/`checkout`/`switch`/`stash`/`merge`/`rebase`/`reset`/`push`); запись — только по явной заявке и только удалённо (ветка + PR, без коммитов в `main` чужого репо). Ссылки на D-170 и ADR-0014.
- **issue #170 закрыт** как выполненный: квартальный самоосмотр #036 сдан 08–09.08.2026.
- **Следующий квартальный самоосмотр — 03.02.2027**: `quarterly-self-review-reminder.yml` (cron 3-го числа Feb/May/Aug/Nov, 06:00 UTC) откроет свежее напоминание — 03.02.2027 09:00 MSK.

## Детали

1. Пока issue #170 оставался открытым, дедупликация по маркеру `self-review-036` не давала cron-напоминанию открыть новый issue (ноябрьское и февральское срабатывания пропускались). Теперь путь свободен.
2. В том же PR — `.dsh-meow/` в `.gitignore` (локальный memory-store meow-memory в git не идёт).

— GONBA
