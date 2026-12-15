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
│   ├── server/notifications/ — заглушка уведомлений о заявке (email/SMS/Telegram)
│   ├── server/runtime/       — HTTP-контур: keep-alive и graceful shutdown
│   ├── hooks/, access/, fields/, blocks/ — типичные Payload-куски
│   ├── HomeCarousel/         — Payload-глобал «Меню-карусель» (config.ts)
│   ├── migrations/           — миграции БД (drizzle), применяются вручную до merge
│   ├── payload.config.ts     — главный конфиг Payload
│   └── payload-types.ts      — auto-generated (gitignored)
└── scripts/                  — обслуживающие CLI-скрипты

deploy/systemd/               — unit-файлы systemd (`gonba`, `gonba-vk-sync.timer/.service`)

scripts/                      — общие deploy/dev помощники
├── safe-build.sh             — обёртка `next build` через systemd-run на проде
└── renormalize-mjs.sh        — пере-выкладка .mjs в LF на машине с CRLF-чекаутом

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
| **Предел ожидания ответа** | `web/src/server/http/fetchWithResponseTimeout.ts` | единственное место, где решён вопрос «сколько ждать ответа внешнего сервиса»: предел стоит на **ожидание ответа**, а **тело после ответа не обрывается** (большой файл на медленной линии имеет право идти дольше) | зовут клиент Диска (`fetchYandexFile`), скачивание фото VK-поста, самозапрос `/api/users/me` и скачивание файлов сида; **без `server-only`** — модуль тянет цепочка `payload.config.ts → collections → yandex-disk.ts`; **не смешивать** с пределом всей обменки (`AbortSignal.timeout`) — см. «Хрупкие места» |
| **Выбрасываемый ответ** | `web/src/server/http/releaseResponseBody.ts` | единственное место, где освобождается тело ответа, который мы **выбрасываем**: непрочитанное тело `Response` **держит сокет занятым** (в Node `fetch` — undici) | зовут клиент Я.Диска, клиент VK-шлюза, автосинк ВК, классификатор ВК, **самозапрос `/api/users/me`** и пять маршрутов (`/api/media/file/[id]`, `/yadisk-api/preview`, `/api/home-carousel/disk-images`, `/api/analytics-informer`, `endpoints/seed`); **без `server-only`** — модуль тянет цепочка `payload.config.ts → collections → yandex-disk.ts`; см. «Хрупкие места» |
| **Область гартов (серверный код)** | `web/tests/int/helpers/serverScope.ts`, `web/tests/int/helpers/sourceTree.ts`, `web/tests/int/helpers/serverRules.ts` | единственное место, где решено, **какой код считается серверным** для обходов-гартов: **граф импортов** от серверных корней (`payload.config.ts`, `instrumentation.ts`, `server/`, `app/api/`, `app/yadisk-api/`, `endpoints/`, серверные компоненты Next) с остановкой на клиентской границе `'use client'`; обход дерева исходников и **сами проверки правил** («предел ожидания ответа», «ответ, который выбрасывают, надо освободить») — здесь же, по одному разу | зовут гарты `#1265`, `#1352`, `#1366`; **область проверки = область действия правила** — см. «Хрупкие места» |
| **Контур Windows-машины** | `.gitattributes`, `scripts/renormalize-mjs.sh`, `web/scripts/run-with-watchdog.mjs` | единственное место, где решено, **в каких окончаниях живут Node-скрипты с shebang** (правило `*.mjs text eol=lf` + скрипт пере-выкладки на машину с CRLF-чекаутом) и **как watchdog запускает команду** (на Windows `npm` — это `npm.cmd`, а `spawn` не резолвит PATHEXT ⇒ запуск идёт через `cmd.exe`) | зовут `web/scripts/run-with-watchdog.mjs`, `scripts/merge-env-from-vault.mjs`, `scripts/karman-prompts.mjs`, `web/scripts/check-next-peer.mjs` и гарт `web/tests/int/safe-maintenance-0-windows-toolchain.int.spec.ts`; **CRLF в `.mjs` ломает и импорт в vitest, и прямой запуск** (shebang превращается в `node\r`), а `spawn` без shell — и `npm run build`, и `npm run test:int`; **на Linux поведение watchdog не меняется** (там `shell` выключен, всё как было) — см. «Хрупкие места» |
| **Предохранители (rate-limit)** | `web/src/server/rate-limit/fixedWindow.ts` | единый in-memory fixed-window счётчик запросов; две формы ответа под прежние вызовы (`rateLimit`, `checkRateLimit`) | зовут UGC-хуки, `/api/ugc/*`, `/api/bookings`, медиа-прокси, чат; **без `server-only`** — его тянет `payload.config.ts` |
| **Доступ (роли и гейты)** | `web/src/server/auth/roles.ts`, `web/src/server/auth/requireRoles.ts`, `web/src/server/auth/requireAdmin.ts` | единая механика «есть ли у пользователя роль из набора» (`hasAnyRole`) + общий гейт маршрута `requireRoles` (401 «не вошёл» против 403 «не та роль») и `requireAdmin` — тонкая обёртка над ним (admin\|manager) | зовут API-маршруты, UGC-ownership, `jobs.access.run` в `payload.config.ts`, **и все правила `web/src/access/*`**; **набор ролей остаётся на своём месте** — у каждого гейта своя политика, и общий гейт их не двигает |
| **Правила slug VK-постов** | `web/src/server/integrations/vkSlug.ts` | единственное место, где решено, как выглядит slug VK-поста: стабильный ключ `vk-<groupId>-<postId>`, текстовый суффикс (транслитерация), полный slug, якорный матч по семействам ключей | зовут автосинк (`server/integrations/vk-auto-sync.ts`) и ручную публикацию из очереди (`app/api/vk-import/queue/[id]/publish/route.ts`); **идентичность поста = ключ, а не текст** — см. «Хрупкие места» |
| **Публикация VK-поста** | `web/src/server/integrations/vkPublish.ts` | единственное место, где решено, **как публикуется VK-пост**: отбор «этот VK-пост уже на сайте?» (`findPublishedVkPost` — семейство slug'ов), **сериализация публикации одного VK-поста внутри процесса** (`withVkPostLock` на ключ `vk:<groupId>:<postId>`) и распознавание нарушения уникальности (`isUniqueViolation`, Postgres `23505`) | зовут автосинк (`server/integrations/vk-auto-sync.ts`) и ручная публикация из очереди (`app/api/vk-import/queue/[id]/publish/route.ts`); **«проверил → создал» под одним замком** — иначе второй путь вклинивается и тот же VK-пост попадает на сайт дважды; замок **внутрипроцессный** (один сервер) — при втором инстансе понадобился бы уникальный индекс на семейство slug'ов; см. «Хрупкие места» |
| **Подпись проекта** | `web/src/utilities/projectLabel.ts` | единственное место, где решено, **что показывать как подпись проекта**: `shortLabel` (короткая подпись оператора), а если он пуст или остался дефолтным (`'Проект'` — `defaultValue` поля) — то `title` | зовут плашка проекта (`projects/PlateCard.tsx`), карточки групп на главной (`components/Home/EthnoGroupCards.tsx`), переключатель проектов (`components/ProjectNav/ProjectSwitcher.client.tsx`), карусель главной (`app/api/home-carousel/route.ts`) и лента проекта (`projects/[slug]/feed/page.tsx`); **заглушка живёт в двух местах** — в коллекции (производитель дефолта) и здесь (потребитель) — и больше нигде; см. «Хрупкие места» |
| **Галерея проекта (автоимпорт VK)** | `web/src/server/integrations/vk-gallery.ts` | единственное место, где решено, **как добавить фото в галерею проекта, не потеряв остальное**: существующая строка переносится **целиком** (вместе с `id` строки и подписью `caption`), новые фото — в конец, дедуп по media-id | зовёт автосинк VK (`server/integrations/vk-auto-sync.ts` → `addPhotosToProjectGallery`); правило **чистое** — проверяется тестом без БД и без сети; см. «Хрупкие места» |
| **Показ медиа в галерее проекта** | `web/src/app/(frontend)/projects/[slug]/gallery/entries.ts` | единственное место, где решено, **какие медиа попадают в галерею**: ключ элемента (`getMediaKey` — по `id`/`yandexPath`/`url`/`filename`, запасной — по позиции) и **правило «оставить первое вхождение каждого ключа»** (`dedupeGalleryEntries` — **один проход** по списку через `Set`, а не поиск первого вхождения для каждого элемента) | зовёт страница галереи (`app/(frontend)/projects/[slug]/gallery/page.tsx`); правило **чистое** — проверяется тестом без БД и без сети; **запасной ключ учитывает позицию**, поэтому два «безымянных» элемента никогда не склеиваются — см. «Хрупкие места» |
| **Local API (поиск по id)** | `web/src/server/payload/findById.ts` | загрузка документа по id с честным разделением «нет документа» (404) и «сбой хранилища» (500) | зовут `/api/ugc/*`, `/api/media/*`, UGC-хуки (`assertVisibleTarget`), **проверку связи в заявке** (`/api/bookings`); **«документа нет» ≠ «хранилище упало»** — см. «Хрупкие места» |
| **Чтение документа коллекции по slug** | `web/src/app/(frontend)/queries/collectionDoc.ts` | единственное место, где решён вопрос «как прочитать документ коллекции на странице-карточке»: параметры запроса `find` (`limit: 1`, `pagination: false`, `where: { slug: { equals: … } }`, `overrideAccess` = «режим предпросмотра включён»), ретрай `withRetry` (pool #040), возврат «документ или `null`» («документа нет» — не то же, что «сбой БД»); рядом — правило «собрать статические пути коллекции» (`staticParamsFindArgs`, `collectionStaticParams`) | зовут страницы-карточки `[slug]`, `posts/[slug]`, `events/[slug]`, `services/[slug]`, `shop/[slug]` и `projects/queries.ts`; **политика остаётся на месте вызова** (коллекция, читать ли черновик, глубина, выборка) — как роли в `server/auth/roles.ts` при общем механизме в `requireRoles.ts`; **модуль лежит в `app/(frontend)/`, а не в `utilities/`** — `draftMode()` читает cookie запроса, а `utilities/` берут и клиентские компоненты, и он **вне цепочки `payload.config.ts`** (там `next/headers` не резолвится); **расхождение копий сохранено, а не выровнено** — `services` и `products` читают только опубликованное, и это решение владельца; **ключ мемоизации — примитив (строка slug), а не объект** — React `cache()` кладёт объектные аргументы в `WeakMap` (по идентичности), а примитивы в `Map` (по значению), то есть объект-литерал `{ slug }` на каждый вызов = **промах кэша** = три одинаковых `SELECT` на страницу проекта — см. «Хрупкие места» |
| **Отказ Payload → ответ маршрута** | `web/src/server/payload/payloadRefusal.ts` | один перевод ошибки Payload в ответ маршрута: отказ с кодом 4xx сохраняет **код и текст** (`ValidationError` → 400, `APIError` из хука коллекции → 429), всё остальное (сбой хранилища) уходит наверх как прежде | зовёт `app/api/bookings/route.ts`; **код берётся из `error.status`, а не из `instanceof`** — в Next-сборке пакет `payload` может оказаться продублирован (тем же приёмом, что `isNotFoundError`); **сбой нельзя маскировать под «край»** — см. «Хрупкие места» |
| **Печать даты на сайте** | `web/src/utilities/formatDate.ts` | единственное место, где решено, **как печатается дата**: локаль `ru-RU` и наборы опций `Intl` — по одной форме на каждую (`formatNumericDate` — `09/12/2026` без локали, `formatDateTime` — `09.12.2026, 18:47:33`, `formatLongDate` — `9 декабря 2026 г.`, `formatShortDateTime`, `formatPostDate`, `formatChatDateTime`, `formatDateParts` — куски `09`/`дек`/`18:47`/`среда 18:47`); **политика (что показывать вместо даты) остаётся на месте вызова** | зовут герой поста (`heros/PostHero/index.tsx`), лента проекта и карточка события (`components/Feed/FeedItem.tsx`), чат (`components/Chat/MessageBubble.tsx`), «Менеджер Яндекс.Диска» (`components/YandexDiskManager/index.tsx`), афиша и карточки событий (`app/(frontend)/events/**`, `app/(frontend)/projects/[slug]/**`, `app/(frontend)/sections/[slug]/**`), очередь VK (`app/(frontend)/vk-import/page.client.tsx`); **без `server-only`** — берут и клиентские компоненты; **два формата расходятся между собой и оставлены как есть** (числовая дата поста `ММ/ДД/ГГГГ` и единицы размера файла `КБ`/`KB`) — это решение владельца, см. «Хрупкие места»; **форматтеры `Intl` — по одному на набор опций, лениво** — `toLocaleString(locale, options)` создаёт ICU-форматтер **на каждый вызов** (≈61 мкс против ≈1,4 мкс у кэшированного), то есть на рендер ленты было до **250 конструкторов** — см. «Хрупкие места» |
| **Разбор входа** | `web/src/utilities/requestBody.ts`, `numbers.ts`, `dates.ts`, `hash.ts`, `env.ts`, `analytics.ts`, `slugParam.ts`, `web/src/server/vk-import/queueId.ts` | разбор тела запроса (`readJsonObject`, `readIntegerId` — «id из тела — именно число»), нормализация чисел (`readBoundedInt` — с границами, `readFiniteNumber` — «число или ничего», `readPositiveInt` — «число или числовая строка — это id, остальное — нет»; **строка — только десятичная запись**: `'0x10'`/`'1e3'` — «значения нет», а `readBoundedInt` отдаёт **всегда точное целое** (`Number.isSafeInteger`), чтобы значение влезало в `bigint` и в `OFFSET`) и дат (`readIsoTimestamp`), общий примитив хеша (`hashWithSalt`), числа из окружения (`readPositiveIntEnv` — «положительное целое или дефолт + предупреждение»; `readNonNegativeIntEnv` — та же форма для мест, где `0` осмыслен), счётчик Метрики (`readYmCounterId` — правило в одном месте), slug из параметра маршрута (`readSlugParam` — **уже декодирован платформой**, второй раз не декодировать), id записи очереди VK-импорта (`readQueueId`) | зовут API-маршруты **и маршруты страниц**; общий контракт — «край = 400, а не 500», числа не доезжают до SQL как `NaN`/`Infinity`, дата проверяется разбором полей (не `Date.parse`), **приведение типа не должно подменять проверку**: `Number(true) === 1` — поэтому id разбирается общей функцией, **форма записи — тоже часть проверки**: `'0x10'` не должен превращаться в id `16`, **значение пагинации — точное целое**: небезопасное целое (`1e20`) выводит `OFFSET` за пределы `bigint` → 500, **конфигурация — тоже вход**: число из env проходит проверку, а не `Number()`; **id из любого входа** (путь, query, тело) проходит общий разбор |
| **Пути и флаги** | `web/src/utilities/diskPaths.ts`, `booleans.ts`, `mediaPath.ts` | общий разбор пути Я.Диска (`normalizeDiskPath`, `folderPrefix`, `isPathUnderFolder`, `getParentPath`), «правдивого» флага (`readBoolean`) и обратного правила «ложь только когда сказано прямо» (`readBooleanDefaultTrue`), путь к медиа на фронте (`toFrontendMediaPath`) | зовут серверные обработчики Я.Диска, админский UI (`YandexDiskManager`), карточки проектов и карусель; **без `server-only`** — модули тянет и клиентский бандл |
| **Правила заявки → одно место** | `web/src/server/booking/bookingRules.ts`, `web/src/server/booking/validateBooking.ts` | единственное место, где решено, **какие `type`/`source` допустимы** (`BOOKING_TYPES`, `BOOKING_SOURCES`) и **на какие коллекции ссылаются поля заявки** (`BOOKING_RELATIONS`); **проверка полей** — в `validateBookingInput` (обязательные поля, даты, количество гостей) | зовут `app/api/bookings/route.ts` **и** коллекцию `collections/Bookings/index.ts` (там — `options` полей `type`/`source`); **без `server-only`** — модуль тянет и `payload.config.ts`; раньше списки были написаны дважды (маршрут и коллекция) и разошлись порядком — см. «Хрупкие места» |
| **Правила media-связей и путь раздачи** | `web/src/utilities/mediaPath.ts` (`mediaProxyUrl`), `web/src/components/InlineEdit/mediaValue.ts` | разбор сырой media-связи Payload (`mediaIdOf`, `mediaCaptionOf`), URL превью (`mediaPreviewUrl`) и **канонический путь раздачи** `/api/media/file/{id}` — всё в одном месте | зовут inline-редакторы (`PageEditor`, `ProjectGalleryEditor`, `ProjectDetailEditor`), галерея «Облако» (`CloudGallery`, `app/(frontend)/oblako`), **производитель** (`collections/Media.ts` → `afterRead` переписывает `doc.url`/`doc.thumbnailURL`) и **кураторские обложки** (`components/ProjectWorld/projectImage.ts`, `components/ProjectWorld/theme.ts`); **строка пути прежняя** — это публичный адрес раздачи, он же записан в `doc.url` в базе; раньше правило было написано руками в шести файлах, а 06.12 (#1387) убраны последние две клиентские копии, и гарт ищет теперь **префикс** `/api/media/file/`, а не только шаблонную подстановку — см. «Хрупкие места» |
| **Проверка использования файла (usage)** | `web/src/utilities/usageCheck.ts`, `web/src/server/media-usage/usageLookup.ts`, `web/src/server/media-usage/findMediaUsage.ts` (+ карта `sources.ts`), `web/src/app/yadisk-api/usage/route.ts` | где используются файлы с Я.Диска: единые **состояния** проверки (`unchecked` / `checking` / `checked` / `failed`), поиск по БД **постранично** (без молчаливого `limit`), сбой хранилища **не выглядит** как «использований нет»; **места использования ищет движок safe-delete** — карта «где живёт медиа» одна (`sources.ts`), набор id — за один запрос | зовёт админский UI (`components/YandexDiskManager`) — колонка «Использование» и **оба** разрушающих пути (перенос в корзину, удаление из контекстного меню); **«Не используется» = «проверка прошла и ничего не нашлось»** — см. «Хрупкие места» |
| **Правило сохранения в inline-редакторах** | `web/src/utilities/saveViaApi.ts` | единственное место, где описано «сохранить через API и показать оператору причину отказа»: сам запрос (метод, `credentials: 'include'`, `Content-Type`, тело) и форма сообщения `Не удалось сохранить (код): текст` (текст ответа обрезан до 200 символов) | зовут семь inline-редакторов (`EditProjectDialog`, `PageEditor`, `PostEditor`, `ProjectDetailEditor`, `ProjectGalleryEditor`, `FooterEditor`, `NavEditor`); **набор ролей, URL, метод и содержимое тела остаются на месте** — общее только правило запроса и форма отказа; раньше правило было написано руками в семи файлах — см. «Хрупкие места» |
| **Отказ Яндекс.Диска → ответ маршрута** | `web/src/server/integrations/yandex-disk.ts` (`yandexDiskErrorResponse`) | один вид ответа на отказ Диска: `{ error, details }` со статусом Диска; различия контуров выражены **параметрами**, а не копиями (`fallbackStatus` — запасной 502, `withCode` — код ошибки Диска в теле, `unknown: 'rethrow'` — чужая ошибка пробрасывается наружу) | зовут `/yadisk-api/download`, `/yadisk-api/preview`, `server/endpoints/yadisk/list-actions.ts`, `server/endpoints/yadisk/upload.ts`, `/api/home-carousel/disk-images`; раньше разбор был написан в пяти местах и **разошёлся на три вида** — см. «Хрупкие места» |
| **Настройки Яндекс.Диска → одно место** | `web/src/server/integrations/yandex-disk-config.ts` | единственное место, где решено, **какая папка считается корнем медиатеки** (`yandexMediaRoot`), **какие папки можно показывать публично** (`yandexPublicGalleryPrefix`), **сколько дней живёт корзина** (`yandexTrashRetentionDays`) и **сколько ждать ответа Диска при скачивании** (`yandexDownloadTimeoutMs`) | зовут `collections/Media.ts` (afterChange), `payload.config.ts` (таймер чистки корзины), `server/endpoints/yadisk/list-actions.ts` (админский маршрут), `/api/home-carousel/disk-images`, `/api/projects/[slug]/yadisk-gallery`, страница галереи проекта, `web/scripts/migrate-media-to-yandex.ts`; **без `server-only`** — модуль тянет цепочка `payload.config.ts`; значения читаются **по требованию**, а не в `const` на импорте (vault наполняет env после загрузки модулей) |
| **Inline-редактор (lite rich-text)** | `web/src/components/InlineEdit/lexical-lite.ts` | конвертер Lexical ↔ HTML для правки текста прямо на сайте + проверка «потянуть ли этот контент» (`hasUnsupportedNodes`, рекурсивная) | зовут `PageEditor` / `PostEditor` / `ProjectDetailEditor`; **граница с потерями**: контент, который конвертер не умеет отдать без потерь, в онсайт-редактор не пускают (правка в /admin) — см. «Хрупкие места» |
| **UGC** | `web/src/server/ugc/` | комментарии, реакции, жалобы, просмотры, антипрофан; **карта «тип жалобы → коллекция» одна** (`UGC_REPORT_TARGET_COLLECTIONS` + `isUgcReportTarget`) | дёргается хуками коллекций `Submissions*` и `ContentReports`; лимиты берёт из `server/rate-limit/`; карту целей берут **и** хук жалоб, **и** хук авто-скрытия (`applyContentReport`), **и** общие помощники (`ugcHelpers`) — раньше соответствие было написано в двух местах, а новая цель жалобы принималась бы, но не скрывалася бы |
| **Клиент Object Storage (S3)** | `web/src/server/ugc/s3.ts` | единственный клиент бакета «Народной ленты»: presigned-PUT, публичный URL объекта, удаление объекта, проверка MIME | зовёт `app/api/ugc/sign-upload/route.ts` (presign), `app/api/ugc/delete-submission/route.ts` (удаление), `server/ugc/hooks/rateLimitSubmission.ts` (проверка mime); **конфигурация читается по требованию**, а **кэш `S3Client` — по ключу из значений кредов**, то есть смена кредов видна без перезапуска — см. «Хрупкие места» |
| **Очередь загрузки «Народной ленты»** | `web/src/components/Lenta/pickQueue.ts` | единственное место, где решено, **сколько файлов влезает в пост** и **когда отзывается preview-URL**: проверка вместимости идёт **до** создания object-URL, поэтому отклонённый файл не оставляет blob-URL | зовёт `components/Lenta/LentaUpload.tsx` (форма загрузки) и `LentaCamera.tsx` (снимок/запись); **вместимость считается по текущей очереди, а не по снимку рендера** — см. «Хрупкие места» |
| **E2E-гейт очереди загрузки** | `web/tests/e2e/lenta-upload.e2e.spec.ts` | живая проверка формы загрузки «Народной ленты» в **настоящем браузере**: переполнение очереди, гонка двух добавлений, уход со страницы с открытой формой, закрытие формы во время записи с камеры | зовёт форму `/lenta`; **измеритель дефекта — счётчик живых object-URL против числа файлов в очереди**, а не текст ошибки; отдельный шаг CI «E2E — форма загрузки «Народной ленты»» — см. «Хрупкие места» |
| **SEO и поиск** | `web/src/seo/`, `web/src/search/` | метаданные, JSON-LD, синонимы, переиндексация | `search:beforeSync` → FTS-индекс; `npm run search:reindex` |
| **Карта сайта (слой)** | `web/src/utilities/siteFacts.cjs`, `web/src/utilities/sitemap.ts` | базовый адрес сайта, список карт и их теги кэша (`.cjs` — читают и рантайм TS, и сборочный конфиг), параметры выборки карты (без молчаливого `limit`) и сборка записей | зовут три маршрута карт (`app/(frontend)/(sitemaps)/*`), `/llms.txt`, хуки ревалидации коллекций и `web/next-sitemap.config.cjs`; **карта = множество опубликованных документов** — тег карты обязан сбрасываться при уходе документа из множества — см. «Хрупкие места» |
| **Редиректы и теги кэша** | `web/src/utilities/cacheTags.ts`, `web/src/utilities/getRedirects.ts`, `web/src/hooks/revalidateRedirects.ts` | единое место для тегов кэша (`REDIRECTS_CACHE_TAG`, `documentCacheTag`, `globalCacheTag`) и для списка «коллекции — цели редиректа»; сам список редиректов кэшируется с тегом и **сроком по времени** | зовут конфиг плагина редиректов (`plugins/index.ts`), общее ядро хуков (`utilities/revalidateHooks.ts`), `components/PayloadRedirects`, **производитель записи глобала** (`utilities/getGlobals.ts`) и **оба хука глобалов** (`Header/hooks/revalidateHeader.ts`, `Footer/hooks/revalidateFooter.ts`); **список редиректов = снимок целей** — смена цели обязана сбрасывать его тег — см. «Хрупкие места» |
| **Тема оформления** | `web/src/providers/Theme/` (`shared.ts`, `types.ts`, `InitTheme/`), `web/src/providers/HeaderTheme/` | `data-theme` на `<html>` + сохранённая тема в `localStorage['payload-theme']`; **константы объявлены ровно в одном месте** (`shared.ts`), тип темы — в `types.ts`; тема шапки — общий компонент `HeaderThemeSetter`, а **какая тема у страницы — свойство маршрута** (видно в его `page.tsx`) | зовут `InitTheme` (скрипт до отрисовки), провайдер темы (`providers/index.tsx`), герой `heros/HighImpact` и пять маршрутов (`[slug]`, `posts`, `posts/[slug]`, `posts/page/[pageNumber]`, `search`); **два писателя темы шапки** (герой и маршрут) — см. «Хрупкие места» |
| **Секреты** | `web/src/server/secrets/` | bootstrap из комнаты КАРМАНА, allowlist runtime-секретов | вызывается из `web/src/instrumentation.ts` до старта рантайма |
| **API** | `web/src/app/api/` | REST: `health`, `media`, `projects`, `ugc`, `bookings`, `analytics-*`, `vk-auto-sync` | вызывается фронтом и внешними таймерами |
| **Деплой и инфра** | `deploy/`, `scripts/`, `.github/workflows/` | сборка в CI, systemd-юниты, таймеры, ssh-конфиг бокса, provision токена | `ci.yml` → `deploy-prod.yml` (по `workflow_run`) → бокс; таймеры → `/api/vk-auto-sync/trigger` |
| **Улей (OpenCode Web)** | `scripts/gonba-kit/`, `scripts/opencode-web.*`, `deploy/systemd/opencode-web*` | веб-UI агента на машине владельца, сторож и лечение сессий | общается с боксом по SSH; **вне мозга проекта** — это эксплуатация, а не разбор заданий |
| **Канал КАРМАНА** | `scripts/karman-prompts.mjs`, `scripts/provision-prompts-token.sh` | получение и архивирование промтов раздела `GONBA` | клиент ходит в раздел КАРМАНА по `PROMPTS_API_URL` + `PROMPTS_TOKEN_GONBA` |
| **Документы процесса** | `docs/`, `AGENTS.md`, `.claude/commands/` | конституция, линза, бэклог, ADR, разборы, исполняемые памятки | `/start` → `/reliz` → `/close_session` — рабочий цикл сессии |
| **Гейт «линза совпадает с кодом»** | `web/tests/int/helpers/lensSync.ts`, `web/tests/int/lens-sync.int.spec.ts` | единственное место, где решено, **как проверить, что линза не разошлась с кодом**: путь из линзы существует + каждая подсистема описана | зовёт гейт `web-quality` (`npm run test:int`), вручную — `npm --prefix web run check:lens`; **правило живёт в одном месте**, гарт — только проверка; красный гейт означает «правь линзу», а не «отключи гейт» |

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

Менеджер Я.Диска ──► POST /yadisk-api/usage ──► usageLookup ──► движок findMediaUsage
        │                    (пути → медиа, постранично)   (карта sources.ts — одна)
        │                                                          │
        │                                                          └──► PostgreSQL
        └──► оба разрушающих пути ──► одна проверка использования

GitHub: push ──► ci.yml (web-quality) ──► workflow_run ──► deploy-prod.yml ──► бокс ──► releases/<sha>
```

**Хрупкие места (проверять в первую очередь):**

- **React `cache()` мемоизирует только по ПРИМИТИВУ.** Правило React 19 (`react/cjs/react.react-server.development.js`, тело `exports.cache`): объектный или функциональный аргумент кладётся в `WeakMap` — то есть **по идентичности**, а примитивный — в `Map`, то есть **по значению**. Вызов с **объектом-литералом** (`{ slug }`) — это **новый ключ на каждый вызов**, то есть мемоизация не работает **вообще**, и это молча: ошибок нет, тесты зелёные, а страница едет в БД трижды. На странице проекта документ читают **трижды** (layout, `generateMetadata`, тело страницы) — и все три запроса были одинаковыми `SELECT … WHERE slug = $1 LIMIT 1`, а population глубины `1` давала ещё и **три одинаковых** `SELECT … FROM media WHERE id IN (…)` (у каждого `payload.find` свой DataLoader). Правило: **ключ мемоизации — строка**, а не объект; гарт (`tests/int/safe-maintenance-0-hot-paths.int.spec.ts`) ищет по коду объектный аргумент у любого `*BySlug(`-вызова. Клиентская сборка `react` (которую грузит vitest) содержит **заглушку** `cache` — вне RSC-рендера она не мемоизирует ничего, поэтому тест проверяет мемоизацию через мок, **воспроизводящий правило RSC-сборки**, и **сверяется с исходником установленного React**.
- **`toLocaleString(locale, options)` создаёт ICU-форматтер на КАЖДЫЙ вызов.** Форма **без опций** (`toLocaleString(locale)`) — исключение: V8 кэширует дефолтный форматтер для локали (≈1,7 мкс). Форма **с опциями** — не кэшируется: ≈**61 мкс** против ≈**1,4 мкс** у кэшированного `Intl.DateTimeFormat.format` (замер: Node 24.19.0, полный ICU, 200 000 вызовов). На рендер ленты проекта (до 50 постов + до 50 событий, где событие печатает дату **четырьмя** формами) это до **250 конструкторов форматтера** — около 15 мс на страницу. Правило: **форматтер по одному на набор опций**, создаётся лениво и живёт до конца процесса (`web/src/utilities/formatDate.ts`).
- **⚠️ Ловушка при кэшировании форматтера: `new Intl.DateTimeFormat(locale)` — это НЕ `toLocaleString(locale)`.** Без опций конструктор берёт дефолт «год-месяц-день» и **теряет время** — `09.12.2026` вместо `09.12.2026, 18:47:33`. Эквивалент дефолтного `toLocaleString` — именно `{ dateStyle: 'short', timeStyle: 'medium' }` (сверено на 1008 датах, байт-в-байт). Наивная замена **меняет видимый текст** на публичных страницах.
- **Кэш не переживает рестарт как «сброс».** `unstable_cache` лежит на диске (`.next/cache`) и переживает `systemctl restart` — глобал отдаст старое, пока не сработает `revalidateTag` из хука. Сырой SQL по глобалу хук не дёргает.
- **Версионированные документы** (Pages/Posts/Projects) читаются из таблицы версий. `UPDATE` по главной таблице не публикует — и следующая публикация затрёт правку.
- **Медиа**: Я.Диск — источник истины, локалка — кэш. Удаление в админке тянет удаление с Я.Диска через `afterDelete`.
- **Места использования медиа описаны в одной карте** (`web/src/server/media-usage/sources.ts`) — она же кормит и safe-delete, и проверку на Я.Диске. **Вторая карта (пути `payload.find` для richtext и блоков) не выражается в принципе:** `where` не умеет ни блоки страниц (путь резолвится по первому подходящему блоку), ни upload-узлы внутри `jsonb` (ссылки на медиа в richtext в `*_rels` не попадают).
- **Очередь файлов «Народной ленты» — правило одно, и оно не внутри React-состояния.** Правило «влезает» живёт в `components/Lenta/pickQueue.ts`, а **считается по текущей очереди**, а не по снимку рендера: снимок устаревает к моменту, когда файл дождался подготовки, и два параллельных добавления (камера + галерея) выбирали «место» по одному снимку — файл уходил молча. Проверка вместимости идёт **до** создания object-URL: отклонённый файл не создаёт blob-URL, который потом не отзывают. **Побочное правило:** асинхронный результат камеры (снимок, остановка записи) не попадает в очередь, если форма уже закрыта.
- **Очередь загрузки проверена браузером, а не только исходниками.** `web/tests/e2e/lenta-upload.e2e.spec.ts` гоняет форму `/lenta` в настоящем Chromium: переполнение, гонка двух добавлений, уход со страницы с открытой формой, закрытие формы во время записи с камеры. **Измеритель дефекта — счётчик живых object-URL против числа файлов в очереди:** утверждение «текст ошибки виден» остаётся зелёным даже под откаченным фиксом, а «живых URL столько же, сколько файлов в очереди» — физически не может быть зелёным при утечке. Гейт принимается **красным на откаченном фиксе** (каждый сценарий падает на своём дефекте), а не «тест зелёный». Отдельный шаг CI, а не ещё один тест в смоук-у: свой браузерный контекст, своя фикстура — «дым» должен остаться дымом.
- **Деплой строго по одному:** второй деплой в окно первого рвёт `EXPECTED_SHA` — и на прод остаётся старая версия. **Уточнение 09.12 (два замера):** расшатывает сверку не «второй деплой», а тем, что **`main` уехал вперёд между стартом деплоя и pull на боксе**: `EXPECTED_SHA` привязан к SHA CI-прогона-тригггера, а бокс тянет `origin/main` на момент своего шага. Красным от этого оказывается деплой **более раннего** коммита (повтор того же SHA зелёный), и **прод при этом не откатывается** — зелёный релиз кода уже стоит, красный прогон лишь задерживает доставку док-коммитов.
- **Приведение типа (`Number(...)`) не должно подменять проверку значения.** `Number(true) === 1`, `Number([5]) === 5`, `Number(['5']) === 5` — и `Number.isInteger(...)` это **не отсекает**, потому что к моменту проверки значение уже число. На разрушающих media-маршрутах (`/api/media/force-delete`, `/api/media/replace`) это означало не «лишнее приняли», а **удаление не того файла**: тело `{"id": true}` удаляло медиафайл **#1**. Правило: id разбирается общей функцией `readPositiveInt` (`web/src/utilities/numbers.ts`) — **число или числовая строка** принимаются (контракт прежний), остальные типы — 400. Проверяется гартом (`tests/int/safe-maintenance-1141.int.spec.ts`): откат правки даёт красный на «`{"id": true}` — 400, файл НЕ удалён».
- **Payload проверяет формат id, но не проверяет, что это целое и не булево.** `isValidID` — это «число и не `NaN`», а `1.5` и `true` этому правилу соответствуют. Дальше Postgres отвечает «неверный синтаксис для типа integer/numeric» (`22P02`) — то есть **500 на маршруте**, а не 400. Замер 04.12: `where "media"."id" = $1` с `1.5` и `true`, `insert … target_id = true` — все `22P02`. **Отсекать мусор обязан вход**, а не Payload: id разбирается `readPositiveInt`. Проверяется гартом `tests/int/safe-maintenance-1229.int.spec.ts` (откат правки медиа-прокси даёт красный **на настоящем** `22P02` от Postgres).
- **Маршрут может обойти канон разбора входа — и обходит его тихо.** `/api/media/file/[id]` (публичная раздача картинок) отдавал id из пути в базу **как есть**, без проверки: дробный сегмент давал **500**, нечисловой — 404 «нет документа» (Payload отвергал его сам, но это тоже «край», а не единое правило), а соседние медиа-маршруты (`/api/media/usage`, `/api/media/force-delete`, `/api/media/replace`) брали `readPositiveInt`. Правило: **id из любого входа** (путь, query, тело) проходит через общий разбор; текст отказа прежний, меняется только код ответа там, где вход был мусором (500 → 400 и 404 → 400).
- **Правило «это id» пишут общим, а не копиями.** В очереди VK-импорта копия гварда `Number(id)` + `Number.isFinite(...)` стояла в **двух** маршрутах (`publish` и `discard`) и пропускала дробное: `Number.isFinite(1.5)` — истина. Теперь правило одно — `readQueueId` (`web/src/server/vk-import/queueId.ts` → `readPositiveInt`); то же и в хуках жалоб (`rateLimitReport` и `applyContentReport` берут **один** разбор id, а не по копии).
- **Slug из параметра маршрута приходит УЖЕ декодированным — декодировать его второй раз нельзя.** Next декодирует сегмент пути сам (маршрутизатор App Router: `getRouteMatcher` → `decodeURIComponent`), а неразбираемую последовательность превращает в **400** ещё до страницы. Проверено 05.12 (#1301) на установленной версии Next (16.3.8): `/posts/%D0%BD…` → `новости`, `/posts/100%25` → `100%`, `/posts/a%2520b` → `a%20b`, `/posts/%` → `DecodeError`. Наш второй разбор (`decodeURIComponent(slug)` в шести маршрутах, двенадцать вызовов) был **вторым разбором уже разобранного**: slug с буквальным `%` давал **500 на публичной странице** (`URIError: URI malformed`), а slug с буквальным `%XX` **искался как другой адрес** (тихая подмена). Правило: `readSlugParam` (`web/src/utilities/slugParam.ts`) — значение берётся как есть; гарт обходит весь `src/app/(frontend)` и требует, чтобы `decodeURIComponent` там не встречался.
- **Номер страницы — тоже вход, и «не целое» ≠ «годный».** `Number.isInteger` отсекает только «не-целое»: `-1` и `1e20` проходят. Дальше цепочка до Postgres: Payload (`sanitizedPage = page || 1` — отрицательное остаётся) → Drizzle (`offset = (page - 1) * limit`) → SQL `offset -24` ⇒ **«OFFSET must not be negative»** ⇒ **500 на публичной странице**; при `1e20` — `offset = 1.2e21` ⇒ **«bigint out of range»**. Правило: номер страницы разбирается `readPositiveInt` (`web/src/utilities/numbers.ts`), мусор ⇒ 404 (страницы нет) — и **проверка стоит до `getPayload`**, то есть на мусорный адрес база не открывается вовсе. Проверено 05.12 (#1301), гарт — `tests/int/safe-maintenance-1301.int.spec.ts`.
- **Гейт роли: механизм один, набор ролей — на своём месте.** Общий гейт `requireRoles` (`web/src/server/auth/requireRoles.ts`) отвечает за «кто вошёл» (401) и «есть ли у него роль» (403), а **набор ролей передаётся аргументом** — у разрушающих media-операций `admin|editor`, у чтения использования `admin|editor|manager`, у инфраструктурного контура (Я.Диск, VK) `admin|manager`. Правка набора ролей — это отдельное решение владельца (постулат «права и доступы не расширяются молча»), а **правка механики** (например, «почему 403 вместо 401») — одна.
- **Правило «сохранить через API» — одно, и оно не в редакторе.** Семь inline-редакторов звали один и тот же `fetch` с одной и той же строкой отказа `Не удалось сохранить (код): текст`; теперь это `web/src/utilities/saveViaApi.ts`. Копии расходятся **молча**: правка формата ошибки в одном редакторе даёт оператору на одном экране другую ошибку, чем на остальных. Гарт проверяет, что строка объявлена **ровно в одном файле проекта**.
- **Отказ Яндекс.Диска на разных маршрутах — один вид ответа.** Разбор ошибки Диска в JSON был написан в пяти местах и **разошёлся на три вида** (базовый, с запасным статусом 502, с кодом ошибки в теле). Теперь это `yandexDiskErrorResponse` (`web/src/server/integrations/yandex-disk.ts`), а различия контуров выражены **параметрами** (`fallbackStatus`, `withCode`, `unknown: 'rethrow'`) — то есть вид ответа один, а политика контура видна явно.
- **Настройка Яндекс.Диска, которую видно в env, обязана влиять на поведение — везде.** Срок
  хранения корзины был написан дважды: фоновый таймер читал `YANDEX_TRASH_RETENTION_DAYS`, а
  админский маршрут («Менеджер Яндекс.Диска») держал **литерал** `10` — то есть открытие корзины
  **удаляло всё старше 10 дней независимо от настройки**, и разрушающий выбор делался по правилу,
  которого оператор не задавал. Корень медиатеки (`YANDEX_DISK_MEDIA_PATH`) был разобран в трёх
  местах (и копии разошлись в хвостовом слеше), белый список публичной галереи
  (`YANDEX_PUBLIC_GALLERY_PREFIX`) — в двух. Теперь всё это в
  `web/src/server/integrations/yandex-disk-config.ts`, а гарт проверяет, что переменная читается
  **ровно в одном файле проекта** (`tests/int/safe-maintenance-1171.int.spec.ts`).
- **Обращение к внешнему сервису без предела ожидания — это не «медленно», а «висит».**
  Скачивание файла с Диска идёт по presigned-ссылке мимо `yandexFetch` (тот — клиент API Диска с
  OAuth-заголовком), и три места ходили туда «сырым» `fetch` без предела: зависшее соединение
  держало HTTP-запрос открытым до системных дефолтов Node (≈5 минут), а для
  `/api/media/file/[id]` — публичного прокси всех картинок сайта — это съедает воркеры Next.
  Теперь это `fetchYandexFile` (`web/src/server/integrations/yandex-disk.ts`): предел ожидания
  **ответа** есть, а **тело не обрывается** по таймауту (большой файл на медленной линии имеет
  право идти дольше — иначе на полпути обрывалась бы картинка).
  **С 05.12 (промт КАРМАНА #1352) сам примитив — общий**
  (`web/src/server/http/fetchWithResponseTimeout.ts`), потому что правило, жившее приватной
  функцией **одного** клиента, до остальных мест не дошло: скачивание фото VK-поста
  (`server/integrations/vk-auto-sync.ts`) и самозапрос `/api/users/me`
  (`utilities/getMeUser.ts`) ходили «сырым» `fetch` без предела. **Фото одного поста
  скачиваются последовательно**, а автосинк живёт внутри Next-сервера — то есть одна серия
  зависаний съедала воркер на минуты. Два смысла предела не смешивают: **предел ожидания
  ответа** (тело не обрывается — файл с Диска, фото с CDN) и **предел всей обменки**
  (`AbortSignal.timeout` — ответ-короткий JSON: шлюз, классификатор, информер, bootstrap).
- **Ответ, который выбрасывают, надо освободить — иначе он занимает сокет.** Тело
  `Response`, которое не прочитано, **держит соединение занятым** (в Node `fetch` —
  undici). Ответ с повторяемым статусом (408/429/500/502/503/504), который клиент
  выбрасывает ради повтора, оставлял после себя **одно занятое соединение** — а повтор
  это ровно тот случай, когда сервис отказал. Пул исчерпан → следующие запросы
  встают в очередь и висят, и «устойчивый к отказам» клиент сам становится причиной
  зависания. Проверено 04.12 (#1246): выбрасываемый ответ **освобождается**
  (`releaseResponseBody` в `server/integrations/yandex-disk.ts`), счёт повторов, паузы
  и вид ответа прежние. Гарт — `tests/int/safe-maintenance-1246.int.spec.ts` (красный на
  откаченном фиксе: на отменённом потоке ответа).
- **Правило освобождения живёт в одном файле — иначе его знает только один клиент.**
  Проверено 05.12 (#1265): правило было применено ровно в одном клиенте (Я.Диск), и
  потому **остальные клиенты и маршруты его молча не знали** — выбрасывали тело в
  девяти местах, среди которых **публичная раздача медиа** (`/api/media/file/[id]` —
  самый горячий маршрут сайта), клиент VK-шлюза (401/503 — штатные режимы отказа,
  то есть утечка повторялась бы на каждом вызове в цикле автосинка) и автосинк ВК
  (скачивание **каждого** фото каждого поста). Теперь помощник общий
  (`server/http/releaseResponseBody.ts`, **без `server-only`** — его тянет цепочка
  `payload.config.ts → collections → yandex-disk.ts`), а гарт обходит
  `src/server`, `src/app/api`, `src/app/yadisk-api`, `src/endpoints` и требует: ветка
  `!x.ok` либо читает тело **в этой ветке**, либо освобождает его
  (`tests/int/safe-maintenance-1265.int.spec.ts`).
- **Область гарта должна совпадать с областью дефекта — иначе гарт честно зелёный.**
  Проверено 05.12 (#1352): десятое место, где выбрасывали тело ответа, оказалось в
  `utilities/getMeUser.ts` — и **не попал в обход**, потому что обход смотрел только
  `src/server`, `src/app/api`, `src/app/yadisk-api`, `src/endpoints`. То есть «серверный
  код» для гарта был определён как «каталог», а не как «исполняется в Node»: модуль
  лежит в `utilities/`, но тянет `next/headers` — то есть **это серверный код**, и его
  `fetch` **держит сокет** ровно так же. Теперь область обхода — «каталог ИЛИ серверный
  рантайм Next» (`next/headers`, `next/server`, `next/cache`; `next/navigation` — **не**
  маркер, его импортируют и клиентские компоненты). Тот же урок применим ко всем
  правилам-«обхода»: правило, у которого **область проверки ≠ область действия**, живёт
  только в части проекта.
- **Область гарта должна считаться по ДОСТИЖИМОСТИ, а не по каталогу — иначе она
  остаётся эвристикой.** Тот же урок, на уровень выше, 05.12 (#1366): после #1352
  область всё ещё определялась «каталог **или** маркер рантайма Next», и это опять
  оказалось **не областью действия правила**. Next-серверный компонент
  (`app/(frontend)/…/page.tsx`) **не обязан** ничего такого импортировать — он серверный
  по умолчанию; сторона Payload (`payload.config.ts`, `collections/`, `globals/`,
  `hooks/`) живёт вообще вне `server/`. Замер: **106 файлов из 426** — гарт проверял
  **четверть** кода, который правила касаются, и был честно зелёный. Теперь область —
  **граф импортов** от серверных корней, с остановкой на клиентской границе
  `'use client'` (ровно так же собирает бандл Next): **291 файл из 426**, строгое
  надмножество прежней области. Правило: **область проверки = достижимость от
  серверного корня**, а не «файл лежит в папке». Гарт — `tests/int/safe-maintenance-1366.int.spec.ts`
  (красный на откаченной области: пропадают Next-серверные компоненты и сторона
  Payload). Обход дерева исходников и сами проверки правил — по одному разу
  (`web/tests/int/helpers/`): **копия правила в двух гартах — это и есть «правило живёт
  в копиях»**, просто на стороне тестов.
- **Секрет, который наполняет комната КАРМАНА, читается по требованию — а не в
  `const` на импорте.** vault-recovery наполняет `process.env` в `instrumentation.ts`
  **уже после того, как модули могли захватить значение в константу**; модуль при
  этом закеширован, то есть перечитывания не будет. Проверено 05.12 (#1265):
  `SARAFAN_GATEWAY_KEY` читался так в клиенте VK-шлюза, тогда как три соседних
  места читали ту же переменную **по требованию** — одна переменная, два способа
  чтения. Расхождение стоило дорого: маршрут говорил «ключ есть», клиент — «ключа
  нет», то есть источник создавался, а синк падал до перезапуска процесса. Правило
  записано в проекте явно (`server/ugc/ugc.ts`, `utilities/getRequestIpHash.ts`,
  `server/integrations/yandex-disk-config.ts`); гарт — «ключ не захватывается в
  константу на импорте». **Закрыто 05.12 (#1280):** последним держателем правила
  был `server/ugc/s3.ts` — `S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY` в `const`
  верхнего уровня; теперь конфигурация S3 читается по требованию, а **кэш
  `S3Client` — по ключу из значений кредов**, то есть смена кредов (ротация)
  видна **без перезапуска** процесса. Гарт —
  `tests/int/safe-maintenance-1280.int.spec.ts` («креды не захватываются в
  константу», «появление кредов видно сразу», «смена кредов видна без
  перезапуска»).
- **Приведение типа не подменяет проверку — и в числовых полях тела тоже.**
  `Number(d.bytes)` — это **приведение**, а не проверка: `Number(true) === 1`,
  `Number([5]) === 5`. Проверено 05.12 (#1280): булево в `bytes`/`width`/
  `height`/`durationSec` проходило и гвард хука, и проверку Payload (её
  `isNumber` — это «число и не `NaN»», а `parseFloat(true)` — `NaN`, а `NaN` не
  проходит проверку `min`), и **настоящее** значение уходило в numeric-колонку:
  **замер на живой локальной БД (Postgres 17)** — `INSERT … (numeric) VALUES
  (true)` → `22P02 «неверный синтаксис для типа numeric: "true"»`. Маршрут
  `POST /api/submissions` **публичный и анонимный** (`create: anyone`), то есть
  это был 500 на публичном маршруте. Теперь числа разбираются общим каноном
  `readFiniteNumber` (`web/src/utilities/numbers.ts` — «число или ничего»), а
  значение **кладётся обратно числом** (Payload приводит строку сам, но булево и
  массив — нет). Гарт — `tests/int/safe-maintenance-1280.int.spec.ts`.
- **Причина сбоя должна доезжать в том же виде, что и сетевой.** Фабрика тела запроса
  (файловый поток, который нельзя переиграть) — **часть попытки**: её сбой (нет файла,
  нет прав) — это сбой той же операции. Раньше она стояла вне `try/catch`, и ошибка
  уходила наружу сырым `ENOENT` — без слова «upload» и без указания, что сломалось,
  тогда как сетевой сбой давал «<операция>: request failed — <причина>». Теперь причина
  приводится к общему виду (проверено 04.12, #1246).
- **Пересборка массива — это замена массива, а не дописывание в него.** Проверено
  06.12 (#1387): автоимпорт VK (`addPhotosToProjectGallery`) пересобирал галерею
  проекта как `current.map((g) => ({ image: … }))` — то есть каждая **существующая**
  строка уходила в обновление **только с картинкой**. `payload.update` с массивом
  **заменяет** массив целиком, поэтому подпись фото (`caption`), которую оператор
  пишет руками в админке и **прямо на сайте** (`ProjectGalleryEditor`,
  `ProjectDetailEditor`) и которая показывается на публичной странице проекта,
  **стиралась** — тихо, без ошибки и без записи в журнал, при каждом автоимпорте
  поста с фотографиями. Правило: **строка переносится целиком** (`{ ...row }`),
  меняется только то поле, ради которого строка меняется — ровно как это уже
  делал операторский путь («Сохраняем исходный объект строки (включая её id)»).
  Теперь сборка галереи — **чистое правило** в одном месте
  (`web/src/server/integrations/vk-gallery.ts`), гарт —
  `tests/int/safe-maintenance-1387.int.spec.ts` (красный на откаченной правке).
- **Правило, написанное в копиях, — это правило, у которого есть жертвы.** Проверено
  06.12 (#1387): правило «подпись проекта = `shortLabel`, а если он дефолтный
  (`'Проект'`) — то `title`» было написано **пятью** копиями в пяти файлах
  (плашка, карточки групп, переключатель проектов, карусель главной, лента
  проекта), а канонический путь раздачи медиа `/api/media/file/{id}` — **ещё в
  двух** (`components/ProjectWorld/projectImage.ts`, `theme.ts`), хотя правило уже
  жило в `utilities/mediaPath.ts`. Считают они одно и то же, но правка любой из
  копий доезжала только до неё — и расхождение видно только оператору и только
  на одной странице. Теперь оба правила живут **по одному разу**
  (`web/src/utilities/projectLabel.ts`, `web/src/utilities/mediaPath.ts`), а гарт
  ищет копии **по признаку**, а не по имени функции: файл, который знает поле
  `shortLabel` **и** знает его заглушку `'Проект'`, — это либо производитель
  дефолта, либо новая копия правила.
- **Версионированные глобалы (`header`, `footer`)** кэшируются отдельно от документов.
- **Тег, написанный руками в двух местах, разъезжается — и запись живёт вечно.**
  Запись `unstable_cache` без `revalidate` живёт до инвалидации по тегу (в Next 16 —
  до года), то есть «производитель пометил одним тегом, сбрасыватель — другим»
  означает **запись, которую нельзя сбросить вообще**. Правило проекта: теги кэша
  живут в `utilities/cacheTags.ts` — и **обе** стороны берут одну и ту же функцию
  (`documentCacheTag`, `globalCacheTag`, `REDIRECTS_CACHE_TAG`). Там, где тег был
  написан строкой в трёх местах (теги глобалов), шапка/подвал могли застыть навсегда
  — и ничто бы об этом не сообщило. Проверяется гартом: «тег `global_…` собирается
  ровно в одном файле» (`tests/int/safe-maintenance-1054-cache-tags.int.spec.ts`).
- **Сбой хранилища на ISR-странице обязан быть виден в логе.** Страница разделов
  (`app/(frontend)/sections/[slug]/`) — ISR (`revalidate = 600`): сбой превращается в
  пустой рендер, который **кэшируется на всё окно ревалидации**, а посетитель видит
  «Пока публикаций нет. Скоро появятся!». Раньше пять одинаковых блоков
  «try { withRetry(find) } catch { [] }» глотали сбой **без следа**. Правило: одна
  выборка — один помощник (`fetchWithDegrade`), и он **логирует причину**; деградация
  (пустые списки, не 500) при этом сохраняется.
- **Тема шапки: писателей должно быть больше одного — только если это задумано.**
  Сейчас их два: маршрут (`HeaderThemeSetter`, тема — его свойство, видно в
  `page.tsx`) и HighImpact-герой (`setHeaderTheme('dark')` при **каждом** рендере).
  На первом рендере побеждает маршрут (эффекты детей идут раньше родительских), но
  любой следующий рендер героя уводит шапку в `dark`. Какая из двух задач правильная —
  решение владельца; до него состояние зафиксировано гартом («писателей ровно три»).
- **Ресурсы, поднятые на `window`, должны сниматься — и по событию, и по
  размонтированию.** Перетаскивание сайдбара «Менеджера Я.Диска»
  (`components/YandexDiskManager/hooks/`) вешало `mousemove`/`mouseup` на `window`
  и снимало их **только** в `mouseup`. Отсюда два дефекта: уход со страницы
  во время перетаскивания оставлял слушатели висеть навсегда, а отпускание
  кнопки **за пределами окна** (событие `mouseup` в браузер не приходит) оставляло
  `body` с курсором `col-resize` и `userSelect: none` — то есть **весь сайт**
  дальше выглядел как в режиме ресайза. Правило: жизненный цикл перетаскивания —
  **чистый модуль** (`sidebarResize.ts`) с внедрённым браузерным API, который
  возвращает **функцию снятия**; её зовут и `mouseup`/`blur`, и хук — при
  размонтировании. Проверяется гартом (`tests/int/safe-maintenance-1125.int.spec.ts`).
- **`Promise.all` по сети глотает отказы — молча и частично.** Сохранение порядка
  плашек (`app/(frontend)/EditableProjectsGrid.tsx`) звало `Promise.all` по
  списку PATCH-ов: отказ одного прерывал ожидание, **остальные отказы** становились
  необработанными (то есть исчезали), а их запросы **уже ушли и уже применились** —
  то есть порядок сохранялся наполовину, а оператор видел одну ошибку из
  нескольких. Правило: `Promise.allSettled` + **сводка по всем отказам**
  (`app/(frontend)/projects/orderPersistence.ts`), причём сообщение об **одном**
  отказе остаётся прежним побайтово.
- **Редьюсер React обязан быть чистым — иначе побочные эффекты выполняются
  дважды.** Опрос чата (`components/Chat/`) держал `setNewIds` и `setTimeout` внутри
  апдейтера `setMessages`: React вызывает апдейтер дважды (StrictMode), а таймер
  подсветки ещё и **никогда не снимался** — уход со страницы бил в состояние
  размонтированного компонента. Правило: слияние — **чистая функция**
  (`mergeMessages.ts`), «новые» считаются **до** обновления состояния, таймеры
  копятся и снимаются при размонтировании.
- **Правило, написанное руками в копиях, разъезжается по копиям — и копии
  разъезжаются между собой.** Разбор media-связи (`mediaIdOf` / `previewFor` /
  `captionOf`) был написан **побайтово одинаково** в двух inline-редакторах, а
  путь раздачи `/api/media/file/{id}` — ещё в шести файлах, включая
  **производителя** (`collections/Media.ts` → `afterRead`). Правило проекта:
  разбор media-связи и путь раздачи живут в `components/InlineEdit/mediaValue.ts`
  и `utilities/mediaPath.ts` (`mediaProxyUrl`). Проверяется гартом («путь раздачи
  собирается ровно в одном файле»). **Маркер гарта должен быть шире, чем форма,
  в которой написана копия** (проверено 06.12, #1387): гарт #1125 искал литерал
  `/api/media/file/${` — то есть **шаблонную** подстановку, — и потому не видел
  копий, где id вписан руками (`/api/media/file/699` в
  `components/ProjectWorld/projectImage.ts`, `/api/media/file/363` — в
  `theme.ts`): правило раздачи жило в трёх местах, а гарт был зелёный. Теперь
  маркер — **префикс** `/api/media/file/`, и копий в `web/src` не осталось.
- **Карта сайта, у которой никто не сбрасывает тег, — это не «старая карта», а навсегда
  замёрзшая.** Запись `unstable_cache` без `revalidate` живёт до инвалидации по тегу, а
  тег сбрасывается только хуком коллекции. Так карта проектов (`/projects-sitemap.xml`)
  перестала меняться с момента первого запроса: новый проект в неё не попадал, а
  удалённый оставался навсегда. Правило: **файл карты и её тег кэша живут рядом**
  (`utilities/siteFacts.cjs` → `SITEMAPS`), и уход документа из опубликованных
  меняет карту при любом правиле `oldPaths`.
- **Список редиректов — это снимок целей, а не указатель на них.** Кэш редиректов
  читается с `depth: 1`, то есть хранит **заполненную** связь — снимок slug'а
  цели. Значит он устаревает не только когда меняют сам редирект, но и когда
  меняют его цель: переименовали страницу — редирект остался на старом адресе,
  и посетитель уходил в 404 (молча: ни ошибки, ни предупреждения в логах).
  Правило: **тег кэша и список целей живут рядом** (`utilities/cacheTags.ts`),
  сброс тега редиректов — в общем ядре хуков, а у самого кэша есть ещё и **срок
  по времени** (страховка на случай, если тег забудут сбросить: запись
  `unstable_cache` без `revalidate` живёт до инвалидации по тегу — в Next 16 это
  год).
- **Кэш на диске переживает деплой.** Запись `unstable_cache` лежит в
  `.next/cache` и переживает `systemctl restart` — то есть переживает и деплой.
  Значит правка, меняющая смысл записи, обязана менять и **ключ** записи:
  иначе старая, посчитанная по старым правилам, продолжит отдаваться (здесь
  это сделано версией ключа `REDIRECTS_CACHE_KEY_VERSION`).
- **«Не используется» ≠ «не проверено».** Ответ проверки использования файла
  читает **разрушающий** код (удалить файл с Диска), поэтому ложный ответ стоит
  оборванной картинки на сайте. Три разные вещи обязаны выглядеть по-разному:
  *проверка прошла и ничего не нашлось* / *проверка не удалась* / *проверка не
  выполнялась*. Раньше все три давали «Не используется»: ошибка глоталась, а
  фоновая волна проверки молча обрезалась на первых шестидесяти файлах.
  Правило: состояния живут в одном месте (`utilities/usageCheck.ts`), а
  выборка — постранично (`server/media-usage/usageLookup.ts`), то есть
  `limit` = размер страницы, а не потолок списка.
- **Разрушающий путь обязан спрашивать.** В «Менеджере Яндекс.Диска» было два
  пути удаления, и правило «спросить, используется ли файл на сайте» стояло
  только в одном: «перетащить в корзину» спрашивал, а «правый клик → Удалить»
  удалял файл **навсегда** молча. Правило: **оба** пути идут через одну
  проверку (`ensureNotUsedOrWarn`), и сорванная проверка разрушать не даёт —
  «не знаем» ≠ «не используется».
- **`pagination: false` в Payload НЕ снимает `limit`.** `find` считает
  `limit = args.limit ?? (pagination ? 10 : 0)` — явный `limit` побеждает и уходит в
  SQL как `LIMIT N`. Снимает его только `limit: 0` (или отсутствие `limit` вместе с
  `pagination: false`). То есть `pagination: false` рядом с `limit: 1000` — это тихая
  потеря: записи сверх тысячи выпадают из карты без единой ошибки в логах.
- **Корень `/sitemap.xml` пишет сборка, а не коммит.** Без `generateIndexSitemap`
  пакет `next-sitemap` собирает urlset из манифеста сборки, а `exclude: ['/*']`
  («любой путь») исключает из него всё ⇒ urlset пустой ⇒ файл не пишется вовсе, и на
  проде остаётся закоммиченный сид с адресами `localhost`. Проверено прогоном пакета.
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
  **Доведено до конца 04.12 (#1246):** `yandexFetch` был **единственной точкой входа
  ровно для одного вызывающего** (галереи), а остальные вызовы модуля писали
  `withRetry(url, { headers: getHeaders() }, …)` **вручную** — то есть гарантия «токен
  подставляется и имеет приоритет над заголовком вызывающего» работала для одного вызова
  из тринадцати. Теперь все вызовы **API Диска** идут через `yandexFetch`; исключение —
  presigned-загрузка (ссылка уже подписана, OAuth-заголовок туда не нужен и не должен
  утекать на сторонний хост). Проверяется гартом: «заголовки Диска не собираются
  вручную» и «нижний уровень повтора зовётся ровно дважды».
- **Ошибка клиента узнаётся по правилу клиента, а не по тексту.** «Токен Диска не
  задан» рождается в клиенте, а узнавать его приходится в маршрутах (без токена
  админский маршрут должен тихо откатиться на список медиа, а не упасть в 500). Раньше
  маршрут сверял **текст** ошибки своей копией предиката — то есть текст был объявлен
  в двух файлах, и его правка в клиенте молча ломала распознавание. Теперь предикат
  живёт в клиенте (`isYandexDiskTokenMissing`), а текст отказа объявлен **в одном файле
  проекта** (его берёт и `payload.config.ts` — сообщение в логе то же). Проверяется
  гартом (`tests/int/safe-maintenance-1246.int.spec.ts`): «текст объявлен ровно в одном
  файле» и «предикат не остался в маршруте».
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
- **Идентичность контента должна кодироваться ОДИН раз.** VK-пост приходит на
  сайт двумя путями — автосинком (`server/integrations/vk-auto-sync.ts`) и
  ручной публикацией из очереди (`app/api/vk-import/queue/[id]/publish/route.ts`),
  — и обе публикации живут в одной коллекции `posts`. Проверено 02.12 (#893):
  пути кодировали «какой это пост» **по-разному** (автосинк — `vk-<group>-<post>-…`,
  ручной — `<group>-<post>-…`, плюс разные таблицы транслитерации), а дедуп у
  автосинка искал по **стабильному ключу**, а ручной маршрут — по **точному полному
  slug'у**. Итог: один и тот же VK-пост **не видел сам себя** и мог попасть на
  сайт дважды (в любом порядке). Общее правило: **у сущности один идентификатор и
  одно место, где он кодируется**; все пути публикации обязаны строить его по
  одному правилу и искать по нему же, а не по «как получилось». И отдельно:
  **дедуп по тексту — не дедуп** (текст и его транслитерация меняются при правке).
- **«Проверил → создал» без замка — это гонка, а не порядок.** Проверено 05.12
  (#1317): #893 свёл **кодирование** идентичности к одному правилу, но **поиск**
  «этот VK-пост уже на сайте?» остался написан руками **в двух путях**
  (автосинк и ручная публикация из очереди) — то есть правило, ради которого
  написан `vkSlug.ts`, не переехало в одно место. Оба пути работают по схеме
  «проверил → создал», и между этими шагами **другой** путь успевал опубликовать
  тот же VK-пост. Оба пути живут **в одном процессе** (systemd-таймер
  `gonba-vk-sync.timer` дёргает `POST /api/vk-auto-sync/trigger` на
  `127.0.0.1:3000` — то есть запуск уходит **внутрь** Next-сервера; ручная
  публикация — маршрут того же сервера), поэтому гонка реальна. Исходы были
  разными: ручная публикация создавала **вторую копию** того же поста под другим
  URL (цикл подбора свободного slug'а видел занятый slug и добавлял суффикс
  `-2`), а автосинк падал на нарушении уникальности `posts.slug` и помечал **весь
  прогон источника** ошибкой. Правило: отбор и создание идут **под одним
  внутрипроцессным замком** на ключ `vk:<groupId>-<postId>`
  (`web/src/server/integrations/vkPublish.ts`), а нарушение уникальности — это
  не 500, а штатная ветка «уже опубликован». **Граница замка — честно названа:**
  он внутрипроцессный; при втором инстансе сервера понадобился бы уникальный
  индекс на семейство slug'ов (миграция схемы → решение владельца).
- **Публичный URL — не то, что можно поменять молча.** Уже опубликованный пост
  имеет адрес, и он живёт. Поэтому «свести два формата к одному» — это не
  «переименовать всё»: новые сущности получают канонический вид, а старые
  остаются на своём, но **оба формата обязаны узнаваться** как одна и та же
  сущность. Проверено 02.12 (#893): legacy-семейство `<group>-<post>` узнаётся
  наравне с каноническим `vk-<group>-<post>` — иначе «починенный» дедуп молча
  не увидел бы старые посты и вернул бы тот же дубль.
- **Одно и то же значение — один формат на сайте.** Цена товара/услуги
  показывалась девятью способами (`1 800 ₽`, `1800 ₽`, `1800 RUB`, `1800 USD`),
  а в двух местах товар **без цены** печатал «null RUB» (проверка стояла на
  `!= null`/`undefined` не всюду). Проверено 02.12 (#893): формат цены живёт в
  `utilities/formatPrice.ts` (`formatPrice` — число с разделителями + знак
  валюты; `null` — «цены нет», а не «null ₽»). Общее правило: **если одно
  значение выводится в нескольких местах, у него должен быть один формат** —
  иначе расхождение видно посетителю, и оно нигде не зафиксировано.
- **id — по канону, а не «любое конечное число».** Проверено 04.12 (#1185): в
  `/api/bookings` id связей и товара разбирались локальным `toNumber` поверх
  `readFiniteNumber` («любое конечное число»), и `0`, `-3`, `1.5` доезжали до БД
  как relationship-id. Payload проверяет **формат** id (`isValidID` смотрит на
  `!Number.isNaN`), но **не существование** записи, — дальше срабатывал внешний
  ключ, то есть клиентский мусор давал **500**. Правило: id разбирается
  `readPositiveInt` (`utilities/numbers.ts`) — «число или числовая строка»,
  «положительное целое»; **«значения нет»** (поле не прислано или прислано
  пустым) — норма, а **«значение есть, но это не id»** — **400**, а не тихая
  потеря связи: раньше заявка создавалась просто без проекта, и оператор не
  узнавал, что клиент прислал мусор.
- **«Край = 400, а не 500» — это касается и отказов Payload.** Local API бросает
  ошибки прямо в маршрут, а REST-обвязка Payload (которой маршрут не пользуется)
  переводит `status` в ответ. Проверено 04.12 (#1185): невалидный `email`
  (`ValidationError`, 400) и лимит из хука коллекции (`APIError`, 429) доходили
  до посетителя как **500**. Правило: ошибка с кодом 4xx — это **отказ** (код и
  текст сохраняются), всё остальное — наша ошибка и 500; **сбой хранилища
  нельзя маскировать под «клиент прислал ерунду»**. Перевод живёт в
  `server/payload/payloadRefusal.ts`.
- **Отказ маршрута — один вид ответа.** Проверено 04.12 (#1185): у `/api/bookings`
  было два вида ответа — `{ error }` у лимита и `{ errors: [...] }` у валидации;
  форма «Лавки» читает только `errors`, поэтому при лимите посетитель видел
  «HTTP 429» вместо нормального текста. Общее правило (то же, что у отказа
  Яндекс.Диска): **один вид ответа на отказ** — список `errors`; разные **тексты**
  внутри списка — можно, разные **формы** — нельзя.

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
- **Список редиректов**: `unstable_cache` с тегом `redirects` **и сроком 1 час**
  (`web/src/utilities/getRedirects.ts`). Тег сбрасывают: хук коллекции `redirects`
  (на изменение **и** на удаление — `web/src/hooks/revalidateRedirects.ts`) и общее
  ядро хуков (`web/src/utilities/revalidateHooks.ts`) при изменении **цели**
  редиректа — список хранит заполненную связь, то есть снимок slug'а цели.
  Цели — `pages` и `posts` (список в `web/src/utilities/cacheTags.ts`); ключ
  записи версионирован, чтобы старая запись на диске не пережила деплой.
- **Кэш документа** (`web/src/utilities/getDocument.ts`): тег `${collection}_${id}`
  — из `utilities/cacheTags.ts`; сбрасывает общее ядро хуков при изменении
  документа.
- **Media файлы** (`/api/media/file/[id]`): `Cache-Control: public, max-age=2592000, immutable` (30 дней в браузере, иммутабельно — потому что URL содержит id). Server-side disk кэш в `MEDIA_CACHE_DIR` чистится TTL-cron'ом (см. секцию Media выше). Никакого `unstable_cache` — endpoint всегда выполняется, но 99% запросов отдают локальный файл, не дёргая Я.Диск.

## Slash-команды

- `/start` — открытие сессии: git pull, прочесть `PENDING_FOLLOWUPS.md` + `PROJECT_STATE.md` (+ `git log` для хронологии), отчёт о состоянии.
- `/reliz` — релизный flow: commit → push → PR → merge → safe-build на проде → restart → проверки.
- `/check` — health-check: dev local + prod endpoints + git ahead/behind + lint/typecheck (быстро).
- `/sql` — выполнение SQL на проде с диалогом-подтверждением (для миграций / data fix).
