# 31.12.2026 — D-170 в канон, `.dsh-meow/` в `.gitignore`, ack и закрытие issue #170

**Тип:** простая (редакционная: канон/README/.gitignore; поведение кода не меняется)
**Обоснование типа:** решение задано письмом brain (mandate D-170) и системным уведомлением meow-memory; архитектурных развилок нет, правится текст и служебный `.gitignore`.
**Промт:** устный («продолжай на твоё усмотрение») + mailbox brain 2026-12-24 (D-170; #170)
**Ветка / PR:** `docs/d170-canon-and-mailbox-debts` / #447

## 1. Поднятый опыт
- `AGENTS.md` → «Sibling-репо…» и «Что НЕЛЬЗЯ» — старая формулировка запрещала любую запись в чужой репо; сверено с ADR-0014.
- `../brain_matrica/adr/0014-write-to-a-foreign-repo-on-request-remotely.md` + `docs/DECISIONS.md` (D-170) — точная норма: локальная копия read-only; запись только по явной заявке и удалённо (ветка + PR, не `main`).
- `mailbox/README.md` — второй носитель той же формулировки.
- `mailbox/to-brain/2026-10-19-launcher-findings-2-3-closed-and-tunnel-identity.md` — формат письма-ответа.
- `.github/workflows/quarterly-self-review-reminder.yml` — cron 3-го числа Feb/May/Aug/Nov 06:00 UTC; ближайшее срабатывание 03.02.2027.
- `docs/followups/in-progress.md` — расхождение письма 17.11 (`PROMPTS_API_URL` уже 200) с backlog; в этот PR не входило.

## 2. Разведка
- **Модули:** `AGENTS.md` (канон), `mailbox/README.md`, `.gitignore`, `mailbox/to-brain/`, `docs/mind/runs/`.
- **Связи:** AGENTS читается всеми агентами; mailbox-письмо читает brain из своего репо; `.gitignore` защищает локальный `memory.db` от коммита.
- **Риски:** оставшиеся старые формулировки разойдутся с ADR-0014; `.dsh-meow/` без ignore мог попасть в git.
- **Факты стенда:** локальный `npm ci` обновил устаревший `node_modules` (Next 15.4.11 → 16.3.8 по lockfile); после этого lint снова запускается.

## 3. Совет
**Не собирался:** задача простая; решение задано ADR-0014/письмом brain, вторая сторона — только точность формулировки (критик/тестер на выходе).

## 4. План
- **Файлы:** `AGENTS.md`, `mailbox/README.md`, `.gitignore`, `mailbox/to-brain/2026-12-31-d170-canon-applied-and-issue-170-closed.md`, этот разбор.
- **Критерий «план выполнен»:** формулировки канона соответствуют ADR-0014 п.1–2; `.dsh-meow/` игнорируется (`git check-ignore`); issue #170 закрыт; письмо brain с указателем на PR и датой следующего самоосмотра; CI `web-quality` зелёный.
- **Что НЕ делаем:** не трогаем прод, не чиним деплой 20.12 и `vkSync` (разбор — отдельно), не переписываем backlog-пункты без проверки, не правим другие репозитории.

## 5. Программист
- Сделано: `AGENTS.md` (§«Sibling-репо», §«Что НЕЛЬЗЯ») и `mailbox/README.md` приведены к D-170/ADR-0014; `.dsh-meow/` добавлен в `.gitignore`; письмо-brain и этот разбор.
- Разошлось с планом: нет.

## 6. Критик
- По коду (тексту): формулировки не противоречат ADR-0014; в списке запретов есть `fetch`/`pull`/`checkout`/`switch`/`stash`/`merge`/`rebase`/`reset`/`push`; оговорены «явная заявка», «только удалённо», «ветка + PR, не main»; почта остаётся каналом по умолчанию.
- По плану: выполнен.

## 7. Тестер (стенд)
- Запущено: `git check-ignore -v .dsh-meow` → `.gitignore:100:.dsh-meow/`; `npm --prefix web run typecheck` → exit 0; `npm --prefix web run lint` → exit 0, 0 errors / 48 прежних warning; CI `web-quality` по PR #447 → success; `gh issue view 170` → closed.
- Ситуации: повторный `npm ci` на Windows-машине — 13 мин, затем гейты зелёные.
- Решает: да.

## 8. Приёмка
- Гейты: локальные typecheck/lint — exit 0; CI `web-quality` — success (PR #447).
- Решение: авто-мерж по правилам «автономии под гейтами» (изменения только документация/`.gitignore`, прод-данные не тронуты).

## 9. Что ушло в опыт
- `AGENTS.md` (канон D-170), `mailbox/README.md`, `mailbox/to-brain/2026-12-31-d170-canon-applied-and-issue-170-closed.md`, этот разбор.
- Вне рамок PR (только чтение): деплой 20.12 (`50652451371`) падает на шаге «Pull latest main on prod» — `fatal: not a git repository` на новом хосте после #446; `vkSync` 6/6 получают `VK Gateway HTTP 404 (wall.get)` (не похоже на «протух токен»). Прод не трогали.

## 10. Что изменилось в линзе/реестре
- ничего — карта проекта не разошлась (изменился канон и служебный файл, новых модулей/ролей нет).
