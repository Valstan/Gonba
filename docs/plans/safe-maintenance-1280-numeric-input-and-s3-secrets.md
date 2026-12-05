# Промт КАРМАНА #1280 — «Безопасное обслуживание»: числа из тела публикации и секреты S3

**Тип:** сложная
**Промт:** КАРМАН #1280 (раздел `GONBA`)
**Ветка:** `refactor/safe-maintenance-1280-numeric-input-and-s3-secrets` (от свежего `origin/main`)

## Цель

Закрыть два настоящих дефекта контура «Народной ленты» (UGC), не меняя публичного
поведения:

1. **Числа из тела публикации не проверяются по канону** — булево/массив в числовом
   поле доезжают до Postgres как есть → `22P02` → **500 на публичном анонимном
   маршруте** `POST /api/submissions`.
2. **Секреты Object Storage читаются на импорте** — `server/ugc/s3.ts` держит
   `S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY` в `const` верхнего уровня, а комната
   КАРМАНА наполняет `process.env` **после** загрузки модулей.

## Поднятый опыт

- `docs/PROJECT_STATE.md` → «Хрупкие места»: правило «приведение типа не подменяет
  проверку» (`Number(true) === 1`, `Number([5]) === 5`) и правило «секрет, который
  наполняет комната КАРМАНА, читается по требованию — а не в `const` на импорте».
- `docs/followups/tech-debt.md` п.1 и `docs/followups/next-steps.md` п.32 — хвост
  промта #1265: `server/ugc/s3.ts` читает секреты на импорте; там же записано
  предписание: «перевести чтение кредов на вызов, а кэш клиента — на ключ из
  значений кредов; приёмка — “смена кредов видна без перезапуска”».
- `docs/mind/runs/2026-12-05-karman-1265-safe-maintenance.md` — метод приёмки
  («красный на откаченном фиксе») и приём «гарт проверяет ветку, а не файл».
- `docs/mind/runs/2026-12-04-karman-1229-safe-maintenance.md` и
  `web/tests/int/safe-maintenance-1229.int.spec.ts` — канон `readPositiveInt` и замер
  `22P02` на живой БД.
- `web/src/utilities/numbers.ts` — `readFiniteNumber` («число или ничего») и
  `readPositiveInt` («число или числовая строка — это id, остальное — нет»).
- `AGENTS.md` → «Грабли внешних клиентов», «Windows-машина владельца».

## Разведка (факты, ссылки на файлы)

- `web/src/server/ugc/hooks/rateLimitSubmission.ts` — `validateMediaDescriptor`:
  `const bytes = Number(d.bytes)` — **приведение вместо проверки**. `Number(true) === 1`,
  `Number([5]) === 5` ⇒ булево проходит гвард «файл не больше лимита».
- Поля `bytes`/`width`/`height`/`durationSec` в `web/src/collections/Submissions.ts` —
  `type: 'number'`, то есть numeric-колонка.
- Payload `isNumber` (`web/node_modules/payload/dist/utilities/isNumber.js`) —
  `!Number.isNaN(Number(value))` ⇒ **булево проходит и валидацию Payload тоже**;
  `parseFloat(true)` → `NaN`, а `NaN` не проходит проверку `min`, так что
  `min: 0` булево тоже не останавливает.
- **Замер на живой локальной БД (Postgres 17, 05.12):**
  `INSERT ... (numeric) VALUES (true)` → `THROW code=22P02 неверный синтаксис для
  типа numeric: "true"`; `(false)` → то же; `1.5` и `'1.5'` → OK.
- Публичность маршрута: `Submissions.access.create = anyone` (`web/src/access/anyone.ts`),
  `POST /api/submissions` — **анонимный** публичный маршрут.
- `web/src/server/ugc/s3.ts` — `const ACCESS_KEY_ID = process.env.S3_ACCESS_KEY_ID || ''`
  и `const SECRET_ACCESS_KEY = ...` на верхнем уровне модуля; кэш `S3Client` —
  единственный (`let cached`), без ключа по значениям кредов.
- `web/src/server/secrets/bootstrap.ts` — `S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY`
  в allowlist `ACCEPTED_SECRET_KEYS` ⇒ комната КАРМАНА их доставляет.
- `web/src/instrumentation.ts` → `bootstrapSecretsFromVault()` наполняет `process.env`
  **после** загрузки модулей; модуль при этом закеширован.

## Решение совета

- **Делаем:** (1) разбор чисел из тела публикации по канону `readFiniteNumber`
  (вход — край ⇒ 400, а не 500); (2) чтение кредов S3 по требованию + кэш клиента
  по значениям кредов.
- **Не делаем:** дефолтный адрес шлюза SARAFAN в git (п.33) — это смена поведения,
  решение владельца; публичные контракты (маршруты, коды, тексты отказа) не меняем.

## Критерий «план выполнен»

1. `POST /api/submissions` с булевым/массивом в числовом поле ⇒ **400**, а не 500;
   валидные числа принимаются как прежде.
2. Смена кредов S3 видна **без перезапуска** процесса.
3. Гарт красный на откаченном фиксе (каждый откат — свой тест).
4. Публичное поведение не изменилось: те же маршруты, коды, тексты, лимиты.
5. `typecheck`, `lint`, инт-тесты — зелёные; CI `web-quality` — зелёный.

## Приёмка

- Гарт: `web/tests/int/safe-maintenance-1280.int.spec.ts` (без БД и без сети).
- Приёмка — **красный на откаченном фиксе**: откат каждой правки по отдельности
  краснит свой тест (замер, а не мнение).
- Локальные гейты: `npm --prefix web run typecheck`, `lint`, `test:int:raw`.
