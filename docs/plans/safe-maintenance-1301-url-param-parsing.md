# Промт КАРМАНА #1301 — «Безопасное обслуживание»: разбор URL-входа на публичных маршрутах

**Тип:** сложная
**Промт:** КАРМАН #1301 (раздел `GONBA`)
**Ветка:** `refactor/safe-maintenance-1301-url-param-parsing` (от свежего `origin/main`)

## Цель

Закрыть два настоящих дефекта **разбора входа из URL** на публичных маршрутах, не
меняя публичного поведения для валидного входа:

1. **Slug декодируется дважды** — Next 16 отдаёт в `params` уже декодированный
   сегмент пути, а шесть маршрутов декодировали его **ещё раз**
   (`decodeURIComponent(slug)`) ⇒ slug с буквальным `%` даёт **500 на публичной
   странице**, а slug с буквальным `%XX` **ищется как другой адрес**.
2. **Номер страницы разбирается приведением типа, а не проверкой** —
   `Number(pageNumber)` + `Number.isInteger(...)` на `/posts/page/[pageNumber]` и
   своя копия того же правила (`Number.parseInt` + `page > 0`) на
   `/projects/<slug>/posts` ⇒ отрицательный и огромный номер страницы дают
   **500 на публичной странице** (отрицательный/непомещающийся `OFFSET`).

## Поднятый опыт

- `docs/PROJECT_STATE.md` → «Разбор входа»: «id из любого входа (путь, query,
  тело) проходит общий разбор» и «приведение типа не должно подменять проверку:
  `Number(true) === 1`».
- `docs/mind/runs/2026-12-05-karman-1280-safe-maintenance.md` — метод приёмки
  («красный на откаченном фиксе», каждый откат краснит свой тест).
- `docs/mind/runs/2026-12-04-karman-1229-safe-maintenance.md` — канон
  `readPositiveInt` и замер `22P02` на живой БД.
- `web/src/utilities/numbers.ts` — `readPositiveInt` («число или числовая строка —
  это id, остальное — нет»), `readBoundedInt` («число с границами»).
- `docs/mind/runs/2026-12-04-karman-1204-safe-maintenance.md` — `readIntegerId`
  (id из JSON-тела) и разница контрактов.
- `AGENTS.md` → «Постмулаты» №3 (CI — единственный гейт), «PR-only flow».

## Разведка (факты, ссылки на файлы)

### Правка 1 — slug декодируется дважды

- **Next декодирует сегмент сам.** `next/dist/shared/lib/router/utils/route-matcher.js`
  → `getRouteMatcher` → `decode(param)` = `decodeURIComponent` в `try/catch`, а
  неразбираемая последовательность → `DecodeError` (E528) → **400** ещё до
  страницы (`next/dist/server/base-server.js`: `err instanceof DecodeError →
  res.statusCode = 400`). Маршрутизатор App Router — `AppPageRouteMatcher extends
  RouteMatcher` (`next/dist/server/route-matchers/app-page-route-matcher.js`),
  а `resolve-routes.js` берёт params именно из `route.match(pathname)`.
- **Замер на установленной версии Next (16.3.8), тот же матчер, которым
  пользуется сервер:**
  ```
  /posts/%D0%BD%D0%BE%D0%B2%D0%BE%D1%81%D1%82%D0%B8 → { slug: 'новости' }
  /posts/100%25                              → { slug: '100%' }
  /posts/a%2520b                             → { slug: 'a%20b' }
  /posts/%                                   → DecodeError (Next отдаёт 400)
  ```
- **Копии правила — двенадцать вызовов в шести файлах:**
  `app/(frontend)/[slug]/page.tsx` (страница + `generateMetadata`),
  `posts/[slug]/page.tsx` (страница + `generateMetadata`),
  `events/[slug]/page.tsx` (страница + `generateMetadata`),
  `services/[slug]/page.tsx` (страница + `generateMetadata`),
  `shop/[slug]/page.tsx` (страница + `generateMetadata`),
  `projects/[slug]/page.tsx` (страница).
- **Расхождение между копиями уже было в проекте:** соседние маршруты того же
  контура (`projects/[slug]/layout.tsx`, `feed`, `lavka`) берут slug из `params`
  **как есть** — и это работает, то есть правило жило в двух видах, и один из
  них был неправильным.
- **Последствия (следствия из замера выше, не из догадок):**
  - slug с буквальным `%` (например `100%`): адрес `/posts/100%25` → Next даёт
    `100%` → наш `decodeURIComponent('100%')` бросает `URIError: URI malformed`
    ⇒ **500 на публичной странице** (и падение сборки, если такой slug попал в
    `generateStaticParams`);
  - slug с буквальной последовательностью `%XX` (текст `a%20b`): адрес
    `/posts/a%2520b` → Next даёт `a%20b` → наш разбор даёт `a b` ⇒ **ищется
    другой slug**, существующая страница выглядит как отсутствующая.

### Правка 2 — номер страницы

- `app/(frontend)/posts/page/[pageNumber]/page.tsx`:
  `const sanitizedPageNumber = Number(pageNumber); if (!Number.isInteger(sanitizedPageNumber)) notFound()`.
  `Number.isInteger` отсекает только «не-целое» — отрицательное и огромное
  проходят.
- `app/(frontend)/projects/[slug]/posts/page.tsx`:
  `Number.parseInt(pageParam || '1', 10)` + `Number.isInteger(page) && page > 0` —
  **своя копия** правила; ноль и отрицательное отсекает, огромное — нет.
- **Цепочка до Postgres (по исходникам установленных пакетов):**
  - Payload `find` (`payload/dist/collections/operations/find.js`):
    `const sanitizedPage = page || 1` — ноль превращается в 1, а **отрицательное
    остаётся** (`-1` — истина);
  - Drizzle (`@payloadcms/drizzle/dist/find/findMany.js`):
    `const offset = (page - 1) * limit` ⇒ для `page = -1`, `limit = 12` → `offset = -24`;
  - Drizzle (`drizzle-orm/pg-core/dialect.js`): `const offsetSql = offset ? sql` offset ${offset}` : void 0`
    ⇒ `offset -24` уходит в SQL как есть ⇒ Postgres: **«OFFSET must not be negative»**;
  - тот же путь для огромного номера: `page = 1e20` ⇒ `offset = 1.2e21` ⇒
    Postgres: **«bigint out of range»**.

## Решение совета

- **Делаем:** (1) единое правило «slug из параметра маршрута — уже декодирован
  платформой» (`web/src/utilities/slugParam.ts` → `readSlugParam`) и перевод
  шести маршрутов на него; (2) разбор номера страницы по канону
  `readPositiveInt` (`utilities/numbers.ts`) в обоих маршрутах пагинации.
- **Не делаем:** канон «край = 400» для страниц (там «край» — это «страницы с
  таким номером нет», то есть **404**, а не 400); замену `notFound()` на
  редирект; изменение набора ролей, лимитов и публичных маршрутов.

## Критерий «план выполнен»

1. `/posts/page/-1` и `/posts/page/99999999999999999999` ⇒ **404**, а не 500, и
   база не трогается вовсе; валидные номера работают как прежде.
2. `/projects/<slug>/posts?page=99999999999999999999` ⇒ страница, а не 500.
3. Ни один публичный маршрут не декодирует slug второй раз; правило одно
   (`utilities/slugParam.ts`).
4. Гарт красный на откаченном фиксе (каждый откат — свой тест).
5. Публичное поведение не изменилось: те же маршруты, те же адреса, те же
   тексты; изменился только ответ на **мусорный** ввод (500 → 404/страница).
6. `typecheck`, `lint`, инт-тесты — зелёные; CI `web-quality` — зелёный.

## Приёмка

- Гарт: `web/tests/int/safe-maintenance-1301.int.spec.ts` (без БД и без сети).
  Внутри — **проверка платформенного контракта** (матчер Next декодирует сегмент)
  и **поведенческая проверка маршрута пагинации** (мусорный номер ⇒ 404, база не
  трогается).
- Приёмка — **красный на откаченном фиксе**: откат каждой правки по отдельности
  краснит свой тест (замер, а не мнение).
- Локальные гейты: `npm --prefix web run typecheck`, `lint`, `test:int:raw`.
