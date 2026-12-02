# Project state — архитектурное состояние

Этот документ описывает текущее состояние проекта: что есть, где лежит, как связано. Здесь — стабильная картина «как устроено», а не «что менялось» (для истории — `git log` + тела PR, [ADR-0007](adr/0007-archive-development-log.md)).

> **Этот документ — линза проекта** ([`docs/mind/README.md`](mind/README.md)). Он отвечает на вопрос «что это за проект, какие у него модули, как они связаны и как устроен приём новых заданий» — не перечитывая весь код.
>
> **Правило обновления:** изменился проект — изменилась линза, **тем же PR**. Новый модуль, новая связь, новое правило — правятся здесь вместе с изменением, а не «потом заведём отдельную карту». Линза, разошедшаяся с кодом, врёт хуже, чем её отсутствие: на неё ссылаются при разборе и верят.

При значимых архитектурных изменениях — обновлять здесь.

---

## Стек

- **Next.js 16** (App Router) + **React 19** — с 12.11 на 16.3.8, закрыт peer-долг L-1 (`@payloadcms/next` 3.90.1 требует `next >=16.3.3 <17.0.0`)
- **Payload CMS 3.90** в том же Next-приложении
- **PostgreSQL 17** через `@payloadcms/db-postgres` (Drizzle ORM) — на проде 17.11 с 08.10 (апгрейд с 16)
- **TypeScript 5.7**, **TailwindCSS 4**
- **npm** (единый пакетный менеджер, #256; лок — `package-lock.json`; лок пишет **npm 11** — пересборка старым npm вырезает аннотации `"libc"`, G590)
- **Node 20** на проде, **24** локально

## Структура репо

```
docs/
├── PROJECT.md                — функциональная документация (env, скрипты, интеграции)
├── PENDING_FOLLOWUPS.md      — открытые задачи и техдолги
├── PROJECT_STATE.md          — этот файл (архитектура)
└── RELEASE_STABILITY_CHECKLIST.md — pre-release checklist

web/
├── src/
│   ├── app/
│   │   ├── (frontend)/       — публичный сайт
│   │   ├── (payload)/        — админка Payload
│   │   └── api/              — REST endpoints
│   ├── collections/          — Payload collections (Projects, Posts, Messages, VkAutoSync, ...)
│   ├── globals/              — Payload globals (Header, Footer, vkAutoSyncSettings, ...)
│   ├── Header/, Footer/      — компоненты глобалов
│   ├── components/           — переиспользуемые UI и доменные компоненты
│   ├── server/integrations/  — интеграции (yandex-disk, vk-auto-sync, vk-import)
│   ├── server/rate-limit/    — единый in-memory rate limit (fixed window)
│   ├── server/auth/          — роли и гейты доступа (requireAdmin, hasAnyRole)
│   ├── server/payload/       — общие хелперы Local API (загрузка документа по id)
│   ├── hooks/, access/, fields/, blocks/ — типичные Payload-куски
│   ├── payload.config.ts     — главный конфиг Payload
│   └── payload-types.ts      — auto-generated (gitignored)
└── scripts/                  — обслуживающие CLI-скрипты

deploy/systemd/               — unit-файлы systemd (`gonba`, `gonba-vk-sync.timer/.service`)

scripts/                      — общие deploy/dev помощники
└── safe-build.sh             — обёртка `next build` через systemd-run на проде

AGENTS.md                     — vendor-neutral канон правил проекта
CLAUDE.md / GEMINI.md / QWEN.md — тонкие адаптеры к AGENTS.md
.claude/
├── commands/                 — исполняемые памятки (/start, /reliz, /check, /sql) — В GIT, применимы любому агенту
├── agents/                   — кастомные субагенты Claude Code (если будут) — В GIT
├── worktrees/                — локальные worktrees Claude — НЕ в git
└── launch.json               — локальный preview-конфиг — НЕ в git
```

## Карта модулей — кто есть в проекте и как связан

**Назначение карты:** когда разбираешь новое задание, ты знаешь, **в какой модуль оно ляжет** и **кого оно задёт**, не читая весь код. Связи — главное: не «какие файлы есть», а «кто кого зовёт».

### Модули

| Модуль | Где | Что делает | Кого зовёт / кем вызывается |
|---|---|---|---|
| **Публичный фронт** | `web/src/app/(frontend)/` | витрина сайта: главная, проекты, разделы проекта, ленты, магазин, услуги, афиша, поиск | тянет контент из Payload (Local API / `getCachedGlobal`), отдаёт `/api/health` |
| **Админка Payload** | `web/src/app/(payload)/`, `web/src/collections/`, `web/src/globals/` | CRUD контента, роли (`admin`/`manager`/`editor`), версии и черновики | хуки → `revalidateTag` → сброс кэша; `afterChange` → Я.Диск |
| **Данные** | PostgreSQL 17 + Drizzle | хранение; `versioned`-документы (Pages/Posts/Projects) читаются из таблицы версий | только через Payload (сырой SQL минует хуки и ломает публикацию) |
| **Интеграции** | `web/src/server/integrations/` | Я.Диск (медиа-хранилище), VK (автоимпорт постов), DeepSeek (классификация), SARAFAN-gateway | вызываются хуками и таймером, не из фронта |
| **Медиа** | `web/src/server/integrations/yandex-disk.ts`, `web/src/app/api/media/` | Я.Диск — первичное хранилище, локалка — TTL-кэш (30 дней) | proxy endpoint `/api/media/file/[id]` → Я.Диск; очистка — `gonba-media-cache.timer` |
| **Я.Диск (клиент)** | `web/src/server/integrations/yandex-disk.ts`, `web/src/server/integrations/yandex-disk-gallery.ts` | **один** HTTP-клиент к Диску: токен + таймаут (15 с) + повтор (2); галерея ходит через него же, а не отдельным клиентом | зовут хуки `Media`, `/api/media/*`, `/api/yadisk/*`, `/yadisk-api/*`, галерея проектов; **тело-файл не переигрывается** — на повтор открывается свежий поток |
| **Предохранители (rate-limit)** | `web/src/server/rate-limit/fixedWindow.ts` | единый in-memory fixed-window счётчик запросов; две формы ответа под прежние вызовы (`rateLimit`, `checkRateLimit`) | зовут UGC-хуки, `/api/ugc/*`, `/api/bookings`, медиа-прокси, чат; **без `server-only`** — его тянет `payload.config.ts` |
| **Доступ (роли и гейты)** | `web/src/server/auth/roles.ts`, `web/src/server/auth/requireAdmin.ts` | единая механика «есть ли у пользователя роль из набора» (`hasAnyRole`) + гейт `requireAdmin` (admin\|manager) | зовут API-маршруты, UGC-ownership, `jobs.access.run` в `payload.config.ts`; **набор ролей остаётся на своём месте** — у каждого гейта своя политика |
| **Local API (поиск по id)** | `web/src/server/payload/findById.ts` | загрузка документа по id с честным разделением «нет документа» (404) и «сбой хранилища» (500) | зовут `/api/ugc/*`, `/api/media/*`, UGC-хуки (`assertVisibleTarget`) |
| **Разбор входа** | `web/src/utilities/requestBody.ts`, `numbers.ts`, `dates.ts`, `hash.ts`, `env.ts`, `analytics.ts` | разбор тела запроса (`readJsonObject`, `readIntegerId`), нормализация чисел (`readBoundedInt` — с границами, `readFiniteNumber` — «число или ничего») и дат (`readIsoTimestamp`), общий примитив хеша (`hashWithSalt`), числа из окружения (`readPositiveIntEnv` — «положительное целое или дефолт + предупреждение»; `readNonNegativeIntEnv` — та же форма для мест, где `0` осмыслен), счётчик Метрики (`readYmCounterId` — правило в одном месте) | зовут API-маршруты; общий контракт — «край = 400, а не 500», числа не доезжают до SQL как `NaN`/`Infinity`, дата проверяется разбором полей (не `Date.parse`), **конфигурация — тоже вход**: число из env проходит проверку, а не `Number()` |
| **Пути и флаги** | `web/src/utilities/diskPaths.ts`, `booleans.ts`, `mediaPath.ts` | общий разбор пути Я.Диска (`normalizeDiskPath`, `folderPrefix`, `isPathUnderFolder`, `getParentPath`), «правдивого» флага (`readBoolean`) и обратного правила «ложь только когда сказано прямо» (`readBooleanDefaultTrue`), путь к медиа на фронте (`toFrontendMediaPath`) | зовут серверные обработчики Я.Диска, админский UI (`YandexDiskManager`), карточки проектов и карусель; **без `server-only`** — модули тянет и клиентский бандл |
| **Inline-редактор (lite rich-text)** | `web/src/components/InlineEdit/lexical-lite.ts` | конвертер Lexical ↔ HTML для правки текста прямо на сайте + проверка «потянуть ли этот контент» (`hasUnsupportedNodes`, рекурсивная) | зовут `PageEditor` / `PostEditor` / `ProjectDetailEditor`; **граница с потерями**: контент, который конвертер не умеет отдать без потерь, в онсайт-редактор не пускают (правка в /admin) — см. «Хрупкие места» |
| **UGC** | `web/src/server/ugc/` | комментарии, реакции, жалобы, просмотры, антипрофан | дёргается хуками коллекций `Submissions*` и `ContentReports`; лимиты берёт из `server/rate-limit/` |
| **SEO и поиск** | `web/src/seo/`, `web/src/search/` | метаданные, JSON-LD, синонимы, переиндексация | `search:beforeSync` → FTS-индекс; `npm run search:reindex` |
| **Секреты** | `web/src/server/secrets/` | bootstrap из комнаты КАРМАНА, allowlist runtime-секретов | вызывается из `web/src/instrumentation.ts` до старта рантайма |
| **API** | `web/src/app/api/` | REST: `health`, `media`, `projects`, `ugc`, `bookings`, `analytics-*`, `vk-auto-sync` | вызывается фронтом и внешними таймерами |
| **Деплой и инфра** | `deploy/`, `scripts/`, `.github/workflows/` | сборка в CI, systemd-юниты, таймеры, ssh-конфиг бокса, provision токена | `ci.yml` → `deploy-prod.yml` (по `workflow_run`) → бокс; таймеры → `/api/vk-auto-sync/trigger` |
| **Улей (OpenCode Web)** | `scripts/gonba-kit/`, `scripts/opencode-web.*`, `deploy/systemd/opencode-web*` | веб-UI агента на машине владельца, сторож и лечение сессий | общается с боксом по SSH; **вне мозга проекта** — это эксплуатация, а не разбор заданий |
| **Канал КАРМАНА** | `scripts/karman-prompts.mjs`, `scripts/provision-prompts-token.sh` | получение и архивирование промтов раздела `GONBA` | клиент ходит в раздел КАРМАНА по `PROMPTS_API_URL` + `PROMPTS_TOKEN_GONBA` |
| **Документы процесса** | `docs/`, `AGENTS.md`, `.claude/commands/` | конституция, линза, бэклог, ADR, разборы, исполняемые памятки | `/start` → `/reliz` → `/close_session` — рабочий цикл сессии |

### Связи, которые чаще всего ломаются

Эти связи — не «очевидное», а места, где правка одного конца рвёт другой. Именно их проверяет разведчик перед задачей.

```
браузер ──► Next (фронт) ──► Payload ──► PostgreSQL
                  │              │
                  │              ├── afterChange ──► revalidateTag ──► сброс unstable_cache
                  │              └── afterChange ──► Я.Диск (медиа)
                  │
                  └──► /api/media/file/[id] ──► MEDIA_CACHE_DIR ──► (cache miss) ──► Я.Диск

systemd timer ──► /api/vk-auto-sync/trigger ──► VK (SARAFAN gateway)
systemd timer ──► gonba-media-cache.timer ──► чистка кэша медиа

GitHub: push ──► ci.yml (web-quality) ──► workflow_run ──► deploy-prod.yml ──► бокс ──► releases/<sha>
```

**Хрупкие места (проверять в первую очередь):**

- **Кэш не переживает рестарт как «сброс».** `unstable_cache` лежит на диске (`.next/cache`) и переживает `systemctl restart` — глобал отдаст старое, пока не сработает `revalidateTag` из хука. Сырой SQL по глобалу хук не дёргает.
- **Версионированные документы** (Pages/Posts/Projects) читаются из таблицы версий. `UPDATE` по главной таблице не публикует — и следующая публикация затрёт правку.
- **Медиа**: Я.Диск — источник истины, локалка — кэш. Удаление в админке тянет удаление с Я.Диска через `afterDelete`.
- **Деплой строго по одному:** второй деплой в окно первого рвёт `EXPECTED_SHA` — и на прод остаётся старая версия.
- **Версионированные глобалы (`header`, `footer`)** кэшируются отдельно от документов.
- **«Документа нет» ≠ «хранилище упало».** Payload сам различает: отсутствующий
  документ → `NotFound` (status 404), обрыв БД/таймаут пула → ошибка без 404. Раньше
  пять маршрутов и UGC-хуки ловили **любую** ошибку `catch`-ом и отдавали 404 — сбой
  хранилища выглядел как отсутствие записи. Теперь различение живёт в
  `server/payload/findById.ts`: `null` = «документа нет», всё остальное пробрасывается.
- **Тело-запроса, которое нельзя переиграть.** Файловый поток, отданный в `fetch`,
  на повторе непригоден (`fetch` бросает «body should not be disturbed or locked») —
  то есть повтор молча НЕ происходит, а настоящая причина сбоя теряется. Поэтому
  клиент Я.Диска принимает **фабрику тела**: на каждой попытке открывается свежий
  поток, а поток неудачной попытки закрывается (иначе висит файловый дескриптор).
  Общее правило: если тело нельзя переиграть — повтор обязан пересоздавать его.
- **Яндекс.Диск — один клиент.** Нормализация пути Диска (`normalizeApiPath`) и
  HTTP-обход (`yandexFetch`: токен + таймаут + повтор) живут в
  `server/integrations/yandex-disk.ts`. Копии нормализации были в шести файлах, а
  галерея ходила в Диск отдельным клиентом без таймаута и без повтора.
- **Не мутируй выборку, по которой идёшь.** `payload.find` по страницам — это
  **OFFSET** (`offset = (page - 1) * limit`), а `totalPages` считается отдельным
  `countDistinct` по той же выборке. Если в цикле меняется поле, по которому
  построен `where` (например, `media.yandexPath`), — обновлённые записи выпадают
  из выборки, и следующий OFFSET-шаг их пропускает. Правило: **сначала собрать
  цели, потом изменить** (фаза сбора только читает — выборка стабильна). Тот же
  класс — список корзины Я.Диска: удаление из обходимого набора сдвигает
  `offset`.
- **`like` по текстовому полю — не «начинается с».** У Payload это «содержит
  каждое пробельное слово»: `ILIKE '%/Мои%' AND ILIKE '%фото/%'`. Для пути с
  пробелом отбор разъезжается; `contains` — это одно `ILIKE '%значение%'`
  целиком. Точность отбора по папке даёт проверка в коде (граница «/»), а не SQL.
- **Канон разбора обязан стоять в том же месте, где вход доезжает до БД.**
  Правило «даты — по полям, числа — конечные» живёт в `utilities/dates.ts` и
  `utilities/numbers.ts`; локальная копия разбора рядом с маршрутом — это
  расхождение (G573 у brain: правило в двух местах чинится в одном). Проверено
  01.12: `Date.parse` в заявках принимал `2026-02-30` (Postgres такую дату не
  принимает ⇒ 500 вместо 400), а локальный `toNumber` пропускал `Infinity`
  (`Number('1e999')`), потому что guard смотрел на `!Number.isNaN` — а
  `Infinity` это не `NaN`. **Фреймворкные валидаторы наследуют ту же дыру:**
  `isNumber` и `isValidID` у Payload тоже смотрят на `!Number.isNaN`.
- **Снимок истории для обработчика ошибки берётся ДО точки отказа.** Журнал
  источника VK (`syncLog`) — это одновременно видимая история прогонов **и**
  счётчик попыток непроходимого поста (`poisonedVkPostIds` считает ошибки по
  журналу). Если снимок берётся уже после вызова, который может упасть, то
  `catch` не «дописывает» запись, а **заменяет** журнал пустым: вся история
  исчезает вместе со счётчиком. Проверено 01.12: недоступный шлюз (протухший
  токен — самое частое) обнулял журнал источника целиком.
- **Конфигурация — тоже вход: число из env проходит проверку, а не `Number()`.**
  `Number(process.env.X || 240)` — это разбор строки, а не проверка числа, и
  дальше значение попадает в код, который с «не-числом» ведёт себя как с числом.
  Проверено 02.12 на лимите медиа-прокси (`MEDIA_FILE_RATE_LIMIT_COUNT`):
  мусор → `NaN` → сравнение `count >= NaN` всегда false → **предохранитель молча
  выключен**; `0` → `count >= 0` всегда true → **после первого запроса не
  проходит ни один** (стена 429 на всей раздаче медиа); окно `0` → корзина
  истекает мгновенно → лимит не срабатывает никогда. Канон —
  `utilities/env.ts` (`readPositiveIntEnv`): плохое значение → дефолт **и
  предупреждение в лог**, а не тишина. Общее правило: **предохранитель, который
  молча выключается, хуже, чем тот, который честно отказывает.**
  **Доведено до конца 02.12 (#553):** канон был применён в **одном** месте из
  восемнадцати, и остальные семнадцать читали числа двумя негодными способами.
  Форма A `Number(env || D)` (7 мест) пропускала `NaN`; форма B `Number(env) || D`
  (10 мест) пропускала отрицательное, дробное и `Infinity`. Отказ в каждом
  месте был **не «не работает», а «работает наоборот»** (замеры в Node):
  `setTimeout(fn, NaN)` срабатывает через ~1 мс → **таймаут обрывает всё**;
  `setInterval(fn, NaN)` → период ~1 мс → **уборка корзины пачкой**;
  `for (attempt = 0; attempt <= NaN; …)` → **0 итераций** → запрос **не уходит
  вообще**, а ошибка врёт «request failed — Unknown error». Теперь у числа из env
  **две формы**, и выбирается по смыслу: `readPositiveIntEnv` (`> 0`) — таймауты,
  интервалы, сроки, лимиты, пороги (там `0` **ломает**); `readNonNegativeIntEnv`
  (`≥ 0`) — число повторов, пауза, номер счётчика (там `0` **осмыслен**).
  **Правило, которое стоит запомнить:** одна форма на проект — но **две**, если
  у значения два разных смысла; и «запретить `0`» — это сужение принимаемого,
  поэтому применять его можно только там, где `0` действительно ломает.
- **У правила разбора бывает больше одной формы — и это не одно и то же.**
  Разбор флага `readBoolean` («правда только для `true`/`'true'`/`1`/`'1'`) и
  обратное правило «ложь только для `false`/`0`/`'false'`/`'0'`/`'no'`»
  (`readBooleanDefaultTrue`) на одном и том же входе давали **противоположные**
  ответы (`'yes'` → `false` против `true`). Проверено 02.12: правило «что
  считается флагом» жило в трёх местах. Сводить два правила в одно нельзя —
  у них разный смысл; но обе формы обязаны жить в `utilities/booleans.ts` и
  называться явно.
- **Набор ролей гейта — политика, и он должен быть записан явно.**
  `requireAdmin` пускает `admin|manager`, а контур очереди VK-импорта сужает это
  до `admin` (публиковать пост может только admin; manager обслуживает
  инфраструктуру). Проверено 02.12: это сужение было написано в четырёх местах
  в трёх формах — и правкой канона его можно было сдвинуть незаметно. Теперь
  набор записан константой `VK_IMPORT_QUEUE_ROLES` в `server/auth/roles.ts`, а
  проверка идёт через общий `hasAnyRole`.
- **Лёгкий rich-text — это граница с потерями, и «сможет отдать» ≠ «сможет
  принять».** Онсайт-редактор (`components/InlineEdit/lexical-lite.ts`) держит
  контент в Lexical, отдаёт его в HTML и принимает обратно. Проверка «потянуть
  ли этот текст» (`hasUnsupportedNodes`) обязана быть **рекурсивной и по типам
  узлов**, а не «по верхнему уровню»: `upload`-узел **внутри абзаца** (картинка
  в тексте) — это тоже узел, и раньше он считался поддерживаемым, а
  `inlineToHtml` его **молча выбрасывал** ⇒ **картинка исчезала с сайта при
  сохранении** страницы/поста/проекта. Проверено 02.12 (#872). Общее правило:
  **конвертер, который не умеет отдать узел, обязан refuse'ить контент целиком**
  (правка идёт в /admin) — ровно тот fail-safe, который модуль и обещал. Иначе
  «мы не теряем сложный контент» — это обещание без проверки.
- **Уровень заголовка — часть содержимого, а не украшение.** В том же конвертере
  `node.tag === 'h3' ? 'h3' : 'h2'` превращал h4 в h2 **при каждом сохранении**
  (`blocks/Content` разрешает h2/h3/h4, `defaultLexical` — весь h1–h6). Общее
  правило: **round-trip через редактор не имеет права менять содержимое** —
  ни текст, ни форматирование, ни уровень заголовка; что конвертер не умеет
  отдать без потерь — отказ, а не «приведём к чему умеем».

### Маршрут приёма нового промта

**Где это описано целиком:** [`docs/mind/INTAKE.md`](mind/INTAKE.md) — кто принимает, как разбирает, кого зовёт, что отдаёт дальше. **Реестр ролей:** [`docs/mind/EXPERTS.md`](mind/EXPERTS.md).

Коротко:

| Тип задания | Маршрут | Кого зовём |
|---|---|---|
| **Простая** (одна-две правки, решение единственное) | координатор → программист → критик → тестер | совет не собирается |
| **Сложная** (несколько модулей, новая граница, публичное поведение) | координатор → разведчик → совет → программист → критик → тестер | до 5 ролей в совете + разведчик |
| **Спорная** («нужно ли это проекту вообще») | координатор → совет → решение, возможно без кода | совет решает, делаем или нет |

**Обязательный шаг перед разбором — подъём опыта:** `docs/followups/`, грабли в `AGENTS.md`, `docs/adr/`, `docs/audits/`, предыдущие разборы в `docs/mind/runs/`, письма Мозга, библиотека Мозга (`brain_find.py`). **Разбор, начатый с нуля, — брак.**

**Приёмка не подменяется:** экспертная система добавляет обсуждение, но «ветка + PR + проверки, решение за человеком» остаётся.

---

## Frontend (публичный сайт)

- Маршруты:
  - `/` — прямой визуальный атлас проектов (`ProjectAtlas`): карточки ведут сразу в проект, generated art дополняет реальные hero/logo. Орбита ADR-0006 снята с пользовательского маршрута, legacy-компоненты временно оставлены для безопасного отката; новая модель — ADR-0008.
  - `/usadba` — этно-модерн лендинг (Hero / 4 группы / Глава / Цитата), ADR-0004 → переехал сюда с `/` (ADR-0006).
  - `/orbit` — `redirect('/')` (legacy, орбита теперь на главной).
  - `/projects` — адаптивная сетка цветных плашек (`EditableProjectsGrid`); поддерживает фильтр `?group=stay|do|see|shop` (по `homepageGroup`).
  - `/projects/[slug]/` — полноценный обзор проектного «мира»; sticky dock и mobile switcher позволяют менять проект и раздел без возврата в каталог. Разделы: `feed | lavka | gallery | chat | contacts`, не образуют последовательную вложенную воронку (ADR-0008).
  - `/posts/[slug]/`, `/events/[slug]/`, `/services/[slug]/`, `/shop/[slug]/`
  - `/search`, `/contact`
  - `/api/health` — readiness/liveness
- **Inline-редактирование** на `/projects`: для админов (роли `admin`/`manager`/`editor`) — кнопка «✎ Редактировать плашки» включает drag-and-drop и модалку правки. Backend — Payload REST API (`PATCH /api/projects/{id}`, `POST /api/media`).
- I18n: только `ru`.

## Admin (Payload)

- Маршруты: `/admin/*`
- Кастомные страницы:
  - `/admin/yadisk` — `YandexDiskManager` (полноценный менеджер Яндекс-облака)
- **CSS-vars сайта** доступны в admin через `(payload)/site-theme.css` (отдельный partial с `:root { ... }` — без Tailwind utilities, чтобы не задеть UI Payload).
- Коллекции:
  - `Users` (admin/manager/editor roles)
  - `Pages`, `Posts`, `Projects`, `Events`, `Services`, `Products`, `Orders`, `Bookings`, `Media`, `Categories`, `Messages`, `VkAutoSync`, `VkImportQueue`
- Globals:
  - `Header`, `Footer`, `vkAutoSyncSettings`, `homeCarousel` (legacy)

## Интеграции

### KARMAN vault — доставка секретов на деплое (ADR-0012, паспорт волны 2)

**С 2026-08-25 комната КАРМАНа — канал доставки, а не только аварийная копия.** Решение владельца: «уйти от ручных правок конфигов на продах, от лазания вручную по прод-серверам». Ключ кладётся в комнату `gonba`, дальше его привозит деплой.

- Шаг `Доставить секреты из комнаты КАРМАНа` в `deploy-prod.yml` стоит **после** `git pull` на боксе (скрипт уже на месте) и **до** рестарта (env свежий к старту процесса).
- Job запрашивает у GitHub подписанное удостоверение репозитория (`id-token: write`, audience `karman-vault`) и передаёт его на бокс **через stdin** — аргументы видны в `ps`, а бокс общий с соседями.
- **Обмен и чтение идут на боксе**, а не в раннере: КАРМАН слушает loopback и наружу не смотрит. Значения секретов в GitHub-раннер не попадают вовсе.
- **Долгоживущих токенов не остаётся нигде.** Удостоверение живёт минуты и одноразово (КАРМАН отбивает повтор `jti`), полученный токен комнаты — часовой, и `scripts/pull-secrets-from-vault.sh` гасит его сам через `DELETE /api/secrets/session`.
- Слияние, а не перезапись: ключи, которых в комнате нет, остаются нетронутыми. Запись атомарная (временный файл → chown/chmod → `os.replace`), права `640 root:valstan` сохраняются, в вывод деплоя идут **только имена** ключей.
- Любой отказ (комната недоступна, личность не в реестре, пустая комната) — мягкий: деплой не падает, сервис поднимается на текущем `gonba.env`, но предупреждение печатается заметно.
- Личность `Valstan/Gonba` (repo id `1209204679`) заведена в реестре КАРМАНа 2026-08-25 с `can_write=true` — право записи нужно для переноса остальных переменных в комнату.
- **Почему захваты env на импорте здесь не мешают:** env-файл пишется до `systemctl restart`, то есть процесс стартует уже с полным окружением. Эта проблема возникла бы при рантайм-тяге (сценарий, который выбрала СЕТКА), а не при доставке на деплое.

### KARMAN vault — recovery-копия секретов (ADR-0012, scenario A)

- Runtime source of truth остаётся `/etc/gonba/gonba.env`.
- `web/src/instrumentation.ts` до старта Node runtime вызывает best-effort bootstrap: если `DATABASE_URL` и `PAYLOAD_SECRET` уже есть, сетевых вызовов нет.
- Адрес комнаты берётся **только** из `SECRETS_VAULT_URL`; дефолта в коде нет намеренно (иначе bootstrap-токен ушёл бы на захардкоженный, возможно устаревший адрес молча).
- При потере обязательных ключей клиент читает recovery-комнату по bootstrap-токену из отдельного `/etc/gonba/secrets-token.env`.
- Allowlist содержит 12 ожидаемых runtime-секретов (включая `IP_HASH_SALT` — с 2026-08-25); локальные значения сильнее vault, чужие имена логируются без значений и игнорируются.
- `SECRETS_TOKEN`/`SECRETS_VAULT_URL` принципиально не принимаются из самой комнаты.

### Yandex.Disk
- Server: `web/src/server/integrations/yandex-disk.ts`
- API: `/yadisk-api/*` (защищено `requireAdmin`)
- Кастомный UI в admin: `/admin/yadisk`
- Авто-загрузка фото-галереи проекта: `web/src/server/integrations/yandex-disk-gallery.ts` + `web/src/components/Gallery/YandexGallerySection.tsx`
- Env: `YANDEX_DISK_TOKEN`, `YANDEX_DISK_BASE_PATH`, `YANDEX_DISK_MEDIA_PATH`, `MEDIA_CACHE_DIR`

### Media — Я.Диск как primary, локалка как TTL-кэш (ADR-0001 Implemented 2026-05-22)
- **Хранение:** Я.Диск — единственный долгосрочный источник. Все записи Media имеют `yandexPath`, `yandexPublicUrl`, `yandexResourceId`, `yandexSha256` и др. в sidebar-полях (readonly).
- **Раздача:** через proxy endpoint `web/src/app/api/media/file/[id]/route.ts`:
  - Cache lookup в `MEDIA_CACHE_DIR` (default `public/media-cache/`; **прод 2026-06-04: `/var/lib/gonba/media-cache`** — вынесен из `public/`, чтобы деплой-сборка не сбрасывала atime → честный сигнал спроса) → fallback `public/media/` (legacy; на проде слит в бэкап `~/media-legacy-bak-20260604` 2026-06-04, дотягивается с Я.Диска по спросу)
  - На cache miss — `getDownloadUrl(yandexPath)` (приватная одноразовая ссылка по токену), `body.tee()` в response + writeStream в кэш
  - Rate-limit 240/min на IP, headers `Cache-Control: max-age=30d immutable`, `X-Cache: HIT | HIT-LEGACY | MISS`
- **Жизненный цикл файла:**
  1. Upload через админку Payload → Payload пишет в `staticDir` (`public/media`)
  2. `afterChange` хук → загрузка на Я.Диск + удаление локала (безусловно после успеха)
  3. Чтение через сайт → endpoint берёт с Я.Диска, сохраняет в `MEDIA_CACHE_DIR` атомарно (`<name>.tmp.<pid>...` → `rename`)
  4. Файлы старше 30 дней в `MEDIA_CACHE_DIR` чистит ежедневный systemd-таймер `gonba-media-cache.timer` (`web/scripts/clean-media-cache.ts`, использует `max(atime, mtime)`)
  5. `afterDelete` хук → удаляет ресурс с Я.Диска (через `yandexPath`/`yandexResourceId`)
- **Защитная сетка** для orphan-записей без `yandexPath` — `npm run media:migrate-yadisk -- --dry` (см. `web/scripts/migrate-media-to-yandex.ts`)
- Подробности и история — [`docs/plans/media-to-yadisk.md`](plans/media-to-yadisk.md), ADR-0001

### VK (импорт постов)
- **Авто-импорт через SARAFAN gateway** (прямые `VK_TOKEN_*` и legacy `vk:import` удалены 2026-08-09):
  - Коллекция `vk-auto-sync` — источники (URL сообщества, токен, интервал, привязка к project/category через relationship)
  - Глобал `vkAutoSyncSettings` — общие настройки
  - Server: `web/src/server/integrations/vk-auto-sync.ts` (`syncAllVkSources`, `syncVkSource`)
  - Resolve helper: `web/src/server/integrations/vk-auto-sync-resolve.ts` (парсинг URL → ID, VK API `groups.getById` для метаданных)
  - API endpoint: `POST /api/vk-auto-sync/trigger`
  - Внешний планировщик: **systemd timer** `gonba-vk-sync.timer` (каждые 3 часа) — на проде
- При создании источника: достаточно ввести URL — метаданные подтянутся автоматически. Токен можно отложить.
- **Многопроектная маршрутизация:** `Posts.project` остаётся канонической привязкой, `relatedProjects` позволяет одной публикации показываться в нескольких лентах. VK-классификатор (`web/src/server/integrations/vk-classifier.ts`) с 2026-08-25 ходит в **DeepSeek** (`/chat/completions`, JSON-режим, D-024) best-effort; при отсутствии ключа или ошибке сохраняется привязка источника. Результат пишется в `vkClassification`, секрет `DEEPSEEK_API_KEY` входит в KARMAN allowlist. **Ключа на проде нет** — за всю историю классификатор ни разу не отработал по-настоящему, все записи `vkClassification` это fallback.
- Миграции `20260809_120000` (VK classification/relatedProjects) и `20260809_120001` (pg_trgm/GIN FTS) применены на production 2026-08-09; кодовый deploy ожидает штатного post-merge workflow.

## БД

- На локалке: локальный PG на машине владельца — `postgresql://gonba:<пароль>@127.0.0.1:5432/gonba` (пароль — файл в профиле пользователя, указатель в `AGENTS.md`), `push: true` (drizzle добавляет колонки автоматически, иногда с y/N-prompt — обходится через `yes y | npm run dev` см. memory `dev_schema_push_prompt`).
- На проде: `push: true` тоже включён, но фактически любые новые поля доезжают через **ручной `ALTER TABLE`** (потому что после `next build` на проде первый запрос не успевает применить schema до прерывания). См. техдолг про полноценные миграции.

## Прод

- VPS, Ubuntu 24.04, доступ по SSH alias `GONBA`, `sudo` без пароля. Хост, порт и пользователь — в `~/.ssh/config` dev-машины, **не в репозитории** (`AGENTS.md → Публичный репозиторий — recon-поверхность`).
- Сервис: `gonba.service` — **standalone-артефакт** (`node server.js`, `WorkingDirectory=<релиз>/current`). С 2026-06-11 бокс — runtime-only: он **общий с другими проектами портфеля**, поэтому build-спайки на нём недопустимы (отсюда переезд сборки в CI). Состав соседей — у brain, в наш репозиторий не выписываем.
- Папка проекта: `/home/valstan/GONBA/` (git-репо остаётся для таймеров/скриптов/миграций), релизы в `/home/valstan/GONBA/releases/<sha>` (держим 3), активный — симлинк `releases/current`.
- **Секреты/конфиг — `/etc/gonba/gonba.env`** (root:valstan, `0640`), **вне дерева репо** (ADR-0005 / pool #008). Читаются тремя юнитами через `EnvironmentFile=` и build'ом через `systemd-run -p EnvironmentFile=`. В репо — только `web/.env.example`. Изменение секрета на проде = правка этого файла (нужен root) + `systemctl restart gonba`.
- **Vault bootstrap — `/etc/gonba/secrets-token.env`** (`0600`, отдельно от восстанавливаемого `gonba.env`). Файл опционален: без него recovery-клиент предупреждает и не мешает обычному старту.
- Build: **в CI** (`deploy-prod.yml`): `STANDALONE_BUILD=1 npm run build:raw` в раннере, prerender читает живую прод-БД через SSH-туннель (`-L 15432:5432`), артефакт scp → `releases/<sha>` → симлинк → restart. План/design-решение — `docs/plans/build-to-ci.md`. On-box `scripts/safe-build.sh` — только hot-fix-fallback (см. шапку скрипта).
- Nginx терминирует TLS, проксирует на `127.0.0.1:3000`. Публичный домен — `гоньба.рф` (`xn--80abf4be9f.xn--p1ai`). `www`-поддомен контента не имеет вообще: отдельный vhost `www-gonba` отдаёт только `301` на apex (оба порта), сертификат один на два имени — линия apex'а, расширенная `--expand`.
- systemd таймер `gonba-vk-sync.timer` каждые 3 часа дёргает `POST /api/vk-auto-sync/trigger`.

## Кэш-инвалидация

- Header global: `unstable_cache` Next.js с тегом `global_header`. Сбрасывается через `revalidateTag` из Payload `afterChange`-хука (`web/src/Header/hooks/revalidateHeader.ts`). **Прямой `UPDATE` в БД** этот хук не дёргает → нужно `systemctl restart gonba`.
- Главная `/` — `revalidate = 600` (dynamic с ISR).
- `/projects` — `revalidate = 30` (быстро подхватывает админские правки плашек).
- **Media файлы** (`/api/media/file/[id]`): `Cache-Control: public, max-age=2592000, immutable` (30 дней в браузере, иммутабельно — потому что URL содержит id). Server-side disk кэш в `MEDIA_CACHE_DIR` чистится TTL-cron'ом (см. секцию Media выше). Никакого `unstable_cache` — endpoint всегда выполняется, но 99% запросов отдают локальный файл, не дёргая Я.Диск.

## Slash-команды

- `/start` — открытие сессии: git pull, прочесть `PENDING_FOLLOWUPS.md` + `PROJECT_STATE.md` (+ `git log` для хронологии), отчёт о состоянии.
- `/reliz` — релизный flow: commit → push → PR → merge → safe-build на проде → restart → проверки.
- `/check` — health-check: dev local + prod endpoints + git ahead/behind + lint/typecheck (быстро).
- `/sql` — выполнение SQL на проде с диалогом-подтверждением (для миграций / data fix).
