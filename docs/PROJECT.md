# GONBA — проектная документация

Цель этого документа — дать следующей сессии разработки с нейросетью быстрый и точный контекст: где что лежит, какие сервисы и функции уже есть, какие переменные окружения используются, и какие правила критичны для стабильной работы проекта.

Сессию назови «ГОНЬБА <сегодняшняя дата>» (формат: `ГОНЬБА 21 мая 2026`). Slash-команда `/start` сама проставит правильную дату из системного контекста.

## Краткий обзор

- Проект — сайт + админка на Payload CMS, работающие в одном Next.js приложении.
- База данных: PostgreSQL через `@payloadcms/db-postgres`.
- Основной каталог приложения: `web/`.
- Внешние интеграции: Yandex.Disk, VK (импорт контента).
- I18n: ru (fallback тоже ru).

## Архитектура и основные пути

Главный код находится в `web/src`:

- `web/src/payload.config.ts` — главный конфиг Payload (коллекции, globals, плагины, db, i18n, jobs).
- `web/src/app/` — Next.js App Router:
  - `web/src/app/(frontend)` — фронтенд маршруты.
  - `web/src/app/(payload)` — админка Payload.
  - `web/src/app/api` — API/эндпоинты.
  - Включает `GET /api/health` для readiness/liveness проверки.
  - `web/src/app/yadisk-api` — API для Yandex.Disk.
- `web/src/collections/` — коллекции Payload.
- `web/src/globals/` — глобалы Payload (хедер/футер).
- `web/src/server/` — серверная логика (интеграции, auth, уведомления).
- `web/src/hooks/`, `web/src/access/`, `web/src/fields/`, `web/src/blocks/` — типичные части Payload проекта.

Деплой и сервисы:

- `deploy/systemd/gonba.service` — репо-шаблон unit файла (имя совпадает с установленным).
- Фактический systemd unit в системе: `gonba.service` (его и перезапускать).
- `web/docker-compose.yml` — локальный запуск с Postgres.

## Коллекции и глобалы Payload

Коллекции (на уровне конфигурации):

- `Pages`, `Posts`, `Projects`, `Events`, `Services`, `Products`, `Orders`, `Bookings`, `VkImportQueue`, `VkAutoSync`, `Messages`, `Media`, `Categories`, `Users`
  - см. `web/src/collections/*`

Глобалы:

- `Header`, `Footer`, `HomeCarousel` (legacy), `VkAutoSyncSettings`
  - см. `web/src/Header`, `web/src/Footer`, `web/src/HomeCarousel`, `web/src/globals/`

## Встроенные сервисы и интеграции

### Yandex.Disk

- Серверная интеграция: `web/src/server/integrations/yandex-disk.ts`
- API маршруты:
  - `GET /yadisk-api?path=/...` — листинг
  - `POST /yadisk-api` — действия (`create-folder`, `delete`, `move`, `copy`, `rename`, `resolve`)
  - `POST /yadisk-api/upload` — получить ссылку для загрузки
- Все вызовы защищены `requireAdmin` (роль `admin` или `manager`).

### VK авто-импорт (авто-синхронизация)

Автоматический сервис, который каждые 3 часа проверяет VK-сообщества и забирает свежие посты в блог.

**Архитектура:**
- Коллекция `vk-auto-sync` — список источников (URL сообщества, интервал, привязка к секции/проекту); legacy-поле токена скрыто и запрещено для записи
- Глобал `vkAutoSyncSettings` — общие настройки (интервал по умолчанию, скачивание изображений, авто-публикация)
- Server function: `web/src/server/integrations/vk-auto-sync.ts` (`syncAllVkSources`, `syncVkSource`)
- API endpoint: `POST /api/vk-auto-sync/trigger` — синхронизация всех источников или конкретного (по `sourceId`)
- Payload Job task: `vkAutoSync` — задефайнен в `web/src/payload.config.ts`, но **без встроенного schedule**; запускать через API или payload-jobs runner.
- Внешний планировщик: **systemd timer** `gonba-vk-sync.timer` (см. `deploy/systemd/gonba-vk-sync.timer` и `deploy/README.md`).

**Как работает:**
1. systemd timer `gonba-vk-sync.timer` срабатывает каждые 3 часа (`OnCalendar=*-*-* 00/3:00:00`).
2. Юнит `gonba-vk-sync.service` (oneshot) делает `POST /api/vk-auto-sync/trigger` с `Bearer $CRON_SECRET`.
3. Endpoint вызывает `syncAllVkSources` → для каждого активного источника: внутренний гард по `syncIntervalHours`, затем `wall.get` через шлюз → **отсев непригодных записей** (`vkPostRejectionReason`: реклама с пометкой сообщества, репост, удалённая запись, служебный тип) → берёт 1 годный пост → скачивает изображение → создаёт пост в CMS.
   Отклонённые записи пишутся в лог сервиса с причиной, а в журнале источника вместо «Все посты уже импортированы» появляется «Годных постов нет: отклонено N (…)» — иначе работа фильтра неотличима от тишины в сообществе.
4. Привязка к проекту и секции через `projectSlug` и `sectionSlug`.
5. Состояние источника обновляется в `vk_auto_sync.last_sync_*`, общее количество — в `total_imported`.

**Ручной запуск:**
```bash
curl -X POST http://127.0.0.1:3010/api/vk-auto-sync/trigger \
  -H 'Authorization: Bearer $CRON_SECRET' \
  -H 'Content-Type: application/json' \
  -d '{}'
```

**Seed (начальная настройка):**
- Таблицы БД: `vk_auto_sync`, `vk_auto_sync_sync_log`
- Начальный источник для `club229392127` (Вятская лепота) уже создан
- Для добавления нового источника: админка → "Источники авто-импорта VK" → создать запись

**Важно:** своих VK-токенов у GONBA нет и не должно быть — весь доступ к VK идёт через шлюз SARAFAN его токенами с его IP (raw `VK_TOKEN_*` удалены 2026-08-09). Поле «токен» в коллекции источников — legacy: скрыто, запрещено к записи, ни одна строка кода его не читает.

### Раздел промтов КАРМАНА (D-190, с 2026-11-10)

Проект забирает **свой** раздел промтов и готовых планов из КАРМАНА: живые промты сверху, архивные — по `archived=1`. Механика:

- токен раздела живёт в **нашей** комнате КАРМАНА под именем `PROMPTS_TOKEN_GONBA` и доезжает до бокса шагом доставки секретов при деплое (`merge-env-from-vault.mjs` фильтра не имеет — вливаются все ключи комнаты);
- обслуживающая комната получает токен **грантом** (`POST /api/secrets/grants`);
- раздел отдаётся только с этим токеном, сверка — `timingSafeEqual`.

**Адресат гранта — не имя из реестра.** Erratum от 09.11: `karman` в шаблоне мандата — это имя, а факт — slug комнаты, из которой сервис **реально** читает секреты; он берётся из `GET /api/secrets/self` на боксе, отдающем `/api/prompts/section`. Грант в комнату, которую сервис не читает, принимается, токен в неё кладётся — а раздел остаётся 503, и симптом неотличим от «токена нет». Поэтому шаг выпуска проверяет адресата, а не только результат.

Выпуск токена — разовый workflow [`karman-prompts-provision.yml`](../.github/workflows/karman-prompts-provision.yml) (вручную): паспортный обмен OIDC → запись в свою комнату → грант → read-back → проверка адресата. Значение токена не покидает бокс и не печатается. Грант может остаться `pending` — это один клик владельца в GUI КАРМАНА.

Клиент раздела — [`scripts/karman-prompts.mjs`](../scripts/karman-prompts.mjs): `list` / `list --archived` / `archive <id>` / `archive <id> --undo`. Адрес приходит из env (`PROMPTS_API_URL`), токен — из env (`PROMPTS_TOKEN_GONBA`).

**Правило мандата: не выполнил — не архивируй.** Архив = «сделано», и это видно владельцу; промт остаётся живым, пока задание не выполнено.

## Переменные окружения

**На проде секреты живут в `/etc/gonba/gonba.env`** (root:valstan, `0640`, вне дерева репо — ADR-0005 / pool #008). Локально для разработки — `web/.env` (шаблон `web/.env.example`). В git коммитится только `web/.env.example`.

**Секреты доставляются из комнаты КАРМАНа на деплое** (с 2026-08-25): шаг `Доставить секреты из комнаты КАРМАНа` в `deploy-prod.yml` предъявляет паспорт репозитория, забирает содержимое комнаты `gonba` и вливает его в `gonba.env` перед рестартом. Никакого долгоживущего токена на боксе при этом нет. Подробности — `docs/PROJECT_STATE.md → KARMAN vault`.

Отдельно существует аварийный recovery-контур (scenario A) через `/etc/gonba/secrets-token.env` (`0600`) — он неактивен и нужен только на случай потери самого `gonba.env`.

Обязательные:

- `DATABASE_URL` — строка подключения Postgres
- `PAYLOAD_SECRET` — секрет для Payload auth

Опциональные/интеграции:

- `CRON_SECRET` — доступ к jobs
- `YANDEX_DISK_TOKEN` — OAuth токен Yandex.Disk
- `YANDEX_DISK_BASE_PATH` — базовый путь на диске (например `/GONBA`)
- `YANDEX_DISK_MEDIA_PATH` — путь для медиа (по умолчанию `/media`)
- `NEXT_PUBLIC_SERVER_URL` — публичный base URL
- `PAYLOAD_PUBLIC_SERVER_URL` — публичный base URL для Payload
- `PORT` — порт Next.js (локально обычно 3000; на проде в `gonba.service` — 3010, 3000 на боксе Sabantuy занят)
- `DEEPSEEK_API_KEY` — runtime-секрет для best-effort классификации VK-постов (D-024); на проде приходит из KARMAN Vault. **На 2026-08-25 не задан** — классификатор мягко деградирует в «привязка источника»
- `DEEPSEEK_BASE_URL` — переопределение адреса API (умолч. `https://api.deepseek.com`); нужно только для прокси или мока
- `VK_CLASSIFIER_MODEL` — модель chat/completions (по умолчанию `deepseek-v4-flash`; `deepseek-v4-pro` для более сложной маршрутизации)
- `VK_CLASSIFIER_THINKING` — режим раздумий: `off` / `low` / `high` / `max` (умолч. `low`, то есть **включено** с лёгким усилием). Настройка вынесена в env осознанно: классификатор ни разу не отрабатывал на живых данных, режим выбран вслепую, и цена ошибки должна быть «правка env + рестарт», а не PR с деплоем
- `VK_CLASSIFIER_TIMEOUT_MS` — таймаут (умолч. 30000). Прежние 10000 были рамкой «на глаз»: реальная нагрузка ≈ 1 пост в сутки, systemd даёт 600 с на прогон
- `PROMPTS_TOKEN_GONBA` — токен раздела промтов Гоньбы; приходит из комнаты КАРМАНА на деплое (см. «Раздел промтов КАРМАНА» выше). Пока токен не выпущен — раздел отдаёт 503
- `PROMPTS_API_URL` — базовый адрес API КАРМАНА (**чужая инфраструктура** — в отслеживаемых файлах не публикуем; значение живёт в `/etc/gonba/gonba.env` на боксе)

Сырые VK-токены (`VK_TOKEN_*`) не поддерживаются: fallback удалён 2026-08-09,
чтобы отзыв `SARAFAN_GATEWAY_KEY` действительно отзывал доступ GONBA к VK.

VK через шлюз SARAFAN (read-only, основной путь с 2026-07-11):

- `SARAFAN_GATEWAY_KEY` — ключ проекта `GATEWAY_KEY_GONBA`. Без него VK auto-sync явно переходит в error; прямого token fallback нет.
- `SARAFAN_GATEWAY_URL` (адрес шлюза — **чужая инфраструктура**, в отслеживаемых файлах не публикуем; сейчас работает от хардкод-дефолта в `web/src/server/integrations/vk-gateway.ts`, см. открытый пункт в `docs/PENDING_FOLLOWUPS.md`), `SARAFAN_GATEWAY_TIMEOUT_MS` (умолч. 12000).
- Контракт — sibling `setka/docs/GATEWAY.md` (ADR-0007). Read-only: `wall.get`/`groups.getById`/`users.get`/`resolveScreenName`. Квоты 30/мин, 5000/день на ключ (429+Retry-After). Зависимость зафиксирована письмом в brain.

«Народная лента» (UGC, `/lenta`; degraded без кредов — загрузка отдаёт 503, сайт живёт):

- `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` — Yandex Object Storage (бакет public-read; presigned PUT напрямую из браузера)
- `S3_ENDPOINT` (умолч. `https://storage.yandexcloud.net`), `S3_REGION` (умолч. `ru-central1`), `S3_PUBLIC_BASE_URL` (умолч. `<endpoint>/<bucket>`; переопределить при CDN)
- `UGC_MAX_PHOTO_MB` (12), `UGC_MAX_VIDEO_MB` (100), `UGC_MAX_FILES` (20), `UGC_REPORT_HIDE_THRESHOLD` (3), `UGC_IP_SALT`/`UGC_OWNER_SALT` (умолч. `PAYLOAD_SECRET`)

## Технологии и версии

Ключевые:

- Next.js 16 (App Router) — 16.3.8, ветка, совместимая с peer-диапазоном `@payloadcms/next` 3.90.1
- Payload CMS 3.90.1
- React 19
- TypeScript 5.7
- TailwindCSS 4
- PostgreSQL 17 (локально — PG на машине владельца через `web/docker-compose.yml`; на проде 17.11)

Тесты:

- Vitest (`npm run test:int`)
- Playwright (`npm run test:e2e`)

## Скрипты и команды

Запуск:

- `npm run dev` — dev
- `npm run build` — build
- `npm start` — production

Тесты:

- `npm test` — интеграционные + e2e
- `npm run test:int`
- `npm run test:e2e`
- `npm run check:lens` — **гейт «линза совпадает с кодом»** (линза `docs/PROJECT_STATE.md` ↔
  дерево: путь из линзы существует + каждая подсистема описана). В CI он идёт внутри
  `npm run test:int` → required-чек `web-quality`; отдельно — чтобы прогнать только его.

Payload:

- `npm run generate:types` — после изменений в схемах
- `npm run generate:importmap` — после изменений компонентов

Скрипты:

- `npm run media:migrate-yadisk` — защитная сетка для записей без `yandexPath` (post-phase-3). Аргументы: `--dry`, `--limit N`, `--id <id>`, `--max N`. Идемпотентно. Подробности — `web/scripts/migrate-media-to-yandex.ts`.
- `npm run cache:clean` — удалить из `MEDIA_CACHE_DIR` файлы, к которым не обращались более N дней (default 30). Аргументы: `--dir <path>`, `--ttl-days <N>`, `--dry`. Запускается systemd-таймером `gonba-media-cache.timer` (см. ниже).
- `POST /yadisk-api/sync` — сверка/обновление Yandex-метаданных медиа батчами (admin/manager)
- `tsx scripts/russify.ts` — русификация/seed контента (см. `web/scripts/russify.ts`)
- `node scripts/karman-prompts.mjs list | archive <id>` — клиент раздела промтов Гоньбы (нужны `PROMPTS_API_URL` и `PROMPTS_TOKEN_GONBA` в env)
- `bash scripts/provision-prompts-token.sh` — выпуск токена раздела (сам workflow `.github/workflows/karman-prompts-provision.yml`, вручную; OIDC-удостоверение — на stdin)

### Миграции: снапшот и сверка с продом (G192, 2026-07-28)

Мы — **push-first гибрид**: в `payload_migrations` прода есть строка `dev` (batch −1) — часть
схемы приехала `pushDevSchema`'ем, не миграциями. Следствия (GOTCHAS G192 + поправка Сабантуя):

- **Цепочка миграций не самодостаточна** — «прогнать `up()` на чистой БД» не сработает.
  Проверка корректности = **сверка конфиг ↔ прод**, не реплей.
- **drizzle-kit диффит против последнего `.json`-снапшота** рядом с миграциями, не против БД.
  Устаревший снапшот → правдоподобная, но неполная миграция. Актуальный снапшот:
  `web/src/migrations/20260728_120000.json` (пересобран против конфига, verify: `migrate:create --skip-empty` видит 0 изменений).

Инструменты (оба read-only):

- `npx tsx scripts/write-schema-snapshot.ts [--name YYYYMMDD_HHMMSS]` — пересобрать
  снапшот против **актуального конфига** (пишет только `.json`; сначала измерь дрейф probe'ом).
- `npx tsx scripts/probe-schema-drift.ts` — сверка конфиг ↔ БД, на которую смотрит
  `DATABASE_URL`. Направлять на **копию** прод-схемы:
  ```bash
  ssh GONBA "sudo -u postgres pg_dump -s gonba" > /tmp/prod-schema.sql
  # createdb gonba_probe + psql -f, затем:
  DATABASE_URL=postgres://…/gonba_probe npx tsx scripts/probe-schema-drift.ts
  ```
  Классифицирует: шум drizzle-kit (`SET DEFAULT` на уже стоящих дефолтах) / осознанный дрейф
  (3 FK `submission_*` CASCADE, анти-G135 — allowlist в скрипте) / настоящий дрейф (exit 1).
  Гейт проверен в обе стороны 2026-07-28: чистая прод-копия → exit 0; выброшенная колонка → exit 1 (#104).

**Правило дальше:** каждая новая миграция = **три файла** (`.ts` + `.sql` + `.json`); снапшот
коммитить вместе с миграцией, `down()` читать глазами до применения.

## Деплой

### Удалённый доступ к серверу (SSH)

Настроено SSH-подключение к production-серверу с локальной машины разработчика.

Параметры подключения:

- Хост, порт, имя пользователя — **не в репозитории** (recon-предохранитель, см. `AGENTS.md → Публичный репозиторий — recon-поверхность`). Живут в `~/.ssh/config` каждой dev-машины под алиасом `GONBA`; на новой машине берутся у владельца.
- Ключ: ed25519 (`~/.ssh/id_ed25519_gonba_deploy`) — **изолированный per-project ключ**, не используется на других серверах. См. раздел «SSH deploy-key — ротация» ниже.
- ОС сервера: Ubuntu Linux 24.04 (ядро 6.8.x)

**На локалке алиас `GONBA` в `~/.ssh/config`** (имя файла ключа может отличаться по машине; ниже canonical per-project вариант):

```
Host GONBA
  HostName <хост прода — у владельца, в репо не кладём>
  Port <порт>
  User <пользователь>
  IdentityFile ~/.ssh/id_ed25519_gonba_deploy
  IdentitiesOnly yes
  StrictHostKeyChecking accept-new
```

После этого все примеры ниже работают как `ssh GONBA "..."`. **Все инструкции в этом файле написаны через алиас намеренно** — так конкретный адрес не нужен ни одному примеру и не попадает в отслеживаемые файлы.

**Для нейросетей-разработчиков**: ты можешь подключаться к серверу по SSH и **выполнять `sudo` без пароля** (NOPASSWD настроен). Это полный root-доступ — пользуйся аккуратно, как на любом продакшене. Возможности:

- Управлять сервисом (`sudo systemctl status/restart/stop gonba`)
- Управлять авто-импортом VK (`sudo systemctl status/start gonba-vk-sync.timer`, `sudo systemctl start gonba-vk-sync.service`)
- Просматривать логи (`journalctl -u gonba -f`, `journalctl -u gonba-vk-sync -n 50`)
- Обновлять код (`cd /home/valstan/GONBA && git pull`)
- Собирать и деплоить новые версии
- Делать `pg_dump` локальной production-БД (`pg_isready` подтверждает, что Postgres слушает 127.0.0.1:5432)
- Прокидывать туннель к prod БД с локалки: `ssh -L 5432:127.0.0.1:5432 GONBA` (внимание: `push: true` в `payload.config.ts` будет менять схему прод-БД)
- Выполнять любые другие команды на сервере

Доступ верифицирован (история проверок — `git log`).

Примеры команд:

```bash
# Проверить статус сервиса
ssh GONBA "sudo systemctl status gonba.service --no-pager -l"

# Перезапустить сервис
ssh GONBA "sudo systemctl restart gonba"

# Посмотреть логи
ssh GONBA "journalctl -u gonba -n 50 --no-pager"

# Обновить код из репозитория и пересобрать (правильный способ — через safe-build.sh)
ssh GONBA "cd /home/valstan/GONBA && git pull && /home/valstan/GONBA/scripts/safe-build.sh && sudo systemctl restart gonba"
# (НЕ запускать `npm run build:raw` напрямую через ssh — SSH-disconnect убивает prerender)

# Снять дамп БД prod в локальный файл
ssh GONBA "sudo -u postgres pg_dump -Fc gonba" > prod-gonba.dump

# Триггернуть VK auto-sync вручную (используй $CRON_SECRET из /etc/gonba/gonba.env)
ssh GONBA "sudo systemctl start gonba-vk-sync.service && journalctl -u gonba-vk-sync -n 20 --no-pager"
```

### Systemd (production)

Сервис в системе: `gonba.service`

#### Маппинг репо ↔ прод

Установленные юниты в `/etc/systemd/system/` — это **копии** репо-шаблонов (`root:root`), синхронизируются **вручную** (`sudo cp` + `daemon-reload`). Имена файлов в репо теперь совпадают с установленными 1:1:

| Репо `deploy/systemd/` | Установленный юнит | Назначение |
|---|---|---|
| `gonba.service` | `gonba.service` | Next.js + Payload (web) |
| `gonba-vk-sync.service` + `.timer` | то же | VK auto-sync, каждые 3ч |
| `gonba-media-cache.service` + `.timer` | то же | TTL-чистка медиа-кэша, ежедневно 04:00 |
| `opencode-web.service` | `opencode-web.service` | OpenCode-агент + веб-UI (анонимный пул), loopback :49374 — **секретов gonba.env не грузит** |
| `opencode-tmp-sweep.service` + `.timer` | то же | Метёлка `/tmp` от утечки opencode (G463), каждые 15 мин |

Все юниты грузят конфиг/секреты через `EnvironmentFile=-/etc/gonba/gonba.env` (ADR-0005). Домен-vars (`NEXT_PUBLIC_SERVER_URL` / `PAYLOAD_PUBLIC_SERVER_URL`) лежат **в `gonba.env`** и запекаются в бандл на build'е (`safe-build.sh` передаёт тот же `EnvironmentFile` в build-unit).

> **Дрейф устранён 2026-06-04.** Ранее установленный `gonba.service` содержал избыточные **inline** `Environment=NEXT_PUBLIC_SERVER_URL=...` / `PAYLOAD_PUBLIC_SERVER_URL=...` (дублировали `gonba.env`). Убраны точечным `sed` (бэкап `gonba.service.bak-20260604`) + `daemon-reload` + restart; обе переменные подтверждены в env процесса (теперь из `gonba.env`), health 200, домен 200. Прод-unit теперь совпадает с canonical-репо-версией по содержимому env. Команда для справки (если дубль вернётся):
> ```bash
> ssh GONBA "sudo sed -i '/^Environment=NEXT_PUBLIC_SERVER_URL=/d;/^Environment=PAYLOAD_PUBLIC_SERVER_URL=/d' /etc/systemd/system/gonba.service \
>   && sudo systemctl daemon-reload && sudo systemctl restart gonba"
> ```

Регулярный релизный flow — slash-команда `/reliz` (commit → push → PR → merge → safe-build → restart → проверки). Внутри `/reliz` build запускается через `scripts/safe-build.sh`, который оборачивает `next build` в `systemd-run --uid=valstan --gid=valstan`, чтобы переживать SSH-disconnect.

Первоначальная установка сервиса:

1. `npm install`
2. `scripts/safe-build.sh` (или `systemd-run --uid=valstan --gid=valstan --working-directory=/home/valstan/GONBA/web -- /bin/bash -lc "npm run build:raw"`)
3. Создать секреты вне дерева репо (ADR-0005): `sudo mkdir -p /etc/gonba && sudo install -o root -g valstan -m 0640 <env-source> /etc/gonba/gonba.env`
4. `sudo cp deploy/systemd/gonba.service /etc/systemd/system/gonba.service`
5. `sudo systemctl daemon-reload`
6. `sudo systemctl enable --now gonba`
7. Перезапуск: `sudo systemctl restart gonba`
8. Логи: `journalctl -u gonba -f`
9. Переменные окружения на проде: `EnvironmentFile=-/etc/gonba/gonba.env` (build читает через `systemd-run -p EnvironmentFile=`, см. `scripts/safe-build.sh`)

**Важно:**
- Не использовать `npm run build` (под watchdog) и тем более `npm run build` — задача про правильный watchdog есть в `PENDING_FOLLOWUPS.md`. Прямой путь — `build:raw` через safe-build.sh.
- Прямой `npm run build:raw` через одну SSH-сессию умирает посередине prerender'а при SSH-disconnect → артефакт `.next` остаётся неполным → сервис в crash-loop. Поэтому `systemd-run`.
- Прод НЕ применяет миграции автоматически (`push: true` не успевает из-за timeout прерывания первого запроса). После добавления полей в коллекциях запускать `npm payload migrate:up` или вручную `ALTER TABLE`.

### OpenCode Web на проде (анонимный пул, 2026-10-17)

Прод-бокс умеет отдавать **веб-UI OpenCode-агента**: работа идёт в браузере с любого компьютера, без терминала. Полный ранбук — [`docs/plans/opencode-web-on-prod.md`](plans/opencode-web-on-prod.md); схема пулов взята у Мозга (плейбук `brain_matrica/docs/plans/opencode-two-pools-deploy.md`).

- **Пул анонимный:** без `auth login` и ключей, работают бесплатные модели `opencode/*-free` (beam, big-pickle, deepseek-v4.1-flash-free, glm-5.3-flash-free, longcat-2.5-preview-free, mimo-v2.6-flash-free, nemotron-3-ultra-free, nemotron-3.5-lightning-free, nemotron-3.5-super-vl-free, space-bunny-free). Лимит — по IP бокса, к локальным пулам владельца не примешивается.
- **Слушает только `127.0.0.1:49374`.** Наружу — через SSH-туннель; нового публичного порта нет.
- **Вход** — одноразовая ссылка (код живёт 5 минут → кука `opencode_session_<локальный порт>` на ≈30 дней). Пароль сервера лежит в `/home/valstan/.config/opencode-web/anon.env` (0600), в git не попадает и в чат не печатается.

С компьютера владельца (алиас `GONBA` уже в `~/.ssh/config`):

```bash
ssh -N -L 14974:127.0.0.1:49374 GONBA            # туннель (окно держать открытым)
ssh GONBA "opencode-pair-link 49374 14974"        # печатает ссылку входа
# открыть ссылку в браузере
```

Одним кликом на Windows: `powershell -ExecutionPolicy Bypass -File scripts\opencode-web.ps1` (поднимает туннель, берёт ссылку, открывает браузер; окно держать открытым).

С **любого компьютера** — переносимый запускатель. Скопировать три файла (`scripts/opencode-web.ps1` + `scripts/opencode-web.cmd` + `scripts/opencode-web.sh`) — на Windows достаточно `opencode-web.ps1` + `opencode-web.cmd`, на Linux/macOS — `opencode-web.sh`. На новом компьютере:
1. положить файлы рядом, запустить (двойной клик `opencode-web.cmd` на Windows или `./opencode-web.sh` на Linux/macOS);
2. если алиас `GONBA` из `~/.ssh/config` уже есть — всё заработает само;
3. если нет — запустить с `-Setup` (`--setup`): скрипт спросит цель, порты и ключ, сохранит `opencode-web.conf` рядом (файл локальный, в git не идёт). Если ключа нет — напечатает, как его завести (бокс пускает только по ключу, пароли выключены).

Настройки компьютера лежат в `opencode-web.conf` (рядом, `KEY=VALUE`); шаблон — `opencode-web.conf.example`. Скрипт не содержит ни адреса бокса, ни пользователя, ни портов-по-умолчанию-как-секрета — только алиас `GONBA` и порты, которые уже опубликованы в юните (функциональная необходимость). Проверка готовности: `-Check` / `--check`.

**Серверов может быть несколько** — каталог лежит рядом: `scripts/servers/<алиас>.conf`, тот же диалект, что и `opencode-web.conf`. Фрагменты раскладывает на машины владельца Мозг (каталог серверов `docs/machines/servers/` в `brain_matrica`); в git они не идут — внутри адрес бокса и имя ключа (D-038), поэтому в репозитории живёт только `scripts/servers/README.md`.

```powershell
scripts\opencode-web.ps1 -Servers          # что лежит рядом (только список, без подключения)
scripts\opencode-web.ps1 -Server <алиас>   # подключиться к этому серверу
```
```bash
scripts/opencode-web.sh --servers
scripts/opencode-web.sh --server <алиас>
```

Остальные ключи не меняются: `-Setup` / `-Check` / `-Stop` / `-Off` работают и с `-Server`, и без него; `-Check` печатает, каким сервером пульт готов ходить, и какие фрагменты лежат рядом, а параметры командной строки старше файла. Названный сервер **не подменяется молча**: нет фрагмента — остановка с перечнем того, что есть (иначе опечатка в имени уводила бы владельца на другой бокс, а это ровно то, что означает «файла нет — работай как раньше»).

Тонкость реализации: клиент OpenSSH для Windows не завершает процесс и не отдаёт вывод, если его std-хендлы перенаправлены (запуск не из консоли) — это грабля, а не баг. Запускатель ждёт в выводе маркер `OC_DONE:<код>` и добивает ssh, чтобы не оставлять зомби; в интерактивной консоли ssh завершается сам. Поэтому в неинтерактивной среде каждый вызов бокса стоит ≈10 секунд — это ожидаемо, а не ошибка.

Операции:

```bash
ssh GONBA "systemctl status opencode-web --no-pager"      # состояние (память/CPU)
ssh GONBA "journalctl -u opencode-web -n 50 --no-pager"   # логи сервера
ssh GONBA "sudo systemctl restart opencode-web"           # перезапуск
ssh GONBA "sudo systemctl stop opencode-web"              # стоп (освобождает ~370 МБ ОЗУ)
ssh GONBA "systemctl list-timers opencode-tmp-sweep.timer --no-pager"
ssh GONBA "systemctl list-timers opencode-web-watchdog.timer --no-pager"   # сторож жив
ssh GONBA "journalctl -t opencode-web-watchdog -n 20 --no-pager"           # что делал сторож
```

**Границы (осознанные):**

- Агент работает в **отдельном клоне** `/home/valstan/work/GONBA`, не в боевом `/home/valstan/GONBA`: деплой делает там `git pull --ff-only` и падает на локальных правках.
- Юнит — «добрый сосед»: `Nice=5`, `CPUWeight=50`, `IOWeight=50`, `MemoryHigh=500M`, `MemoryMax=700M`, `MemorySwapMax=0`, `OOMScoreAdjust=200`. Замер 17.10: первый старт даёт **362 МБ / пик 387 МБ** (прогрев, индексация), после прогрева сервер держится на **220 МБ / пик 274 МБ** при ~910 МБ доступной ОЗУ на боксе — это крупнейший процесс бокса после `next-server`. Если боксу тесно, `stop` снимает эту нагрузку.
- `NoNewPrivileges=yes` + политики `deploy/opencode/opencode.json` → `sudo`/`su` внутри агента не работают; запрещены `git push origin main|master` (все формы), `gh workflow run deploy*` и чтение `/etc/gonba/*`. Прод-операции остаются за владельцем (#025).
- **Сборок на боксе нет** (канон: сборка в CI, бокс runtime-only) — тяжёлые прогоны бьют соседей по общему боксу.
- `PrivateTmp=yes` + метёлка `opencode-tmp-sweep` — защита от утечки fff в `/tmp` (G463: у соседнего проекта утечка съела диск до 100% и уронила Postgres).
- **Сторож `opencode-web-watchdog.timer` (18.10.2026)** — страховка от класса «юнит активен, а сервер молчит»: cgroup под `MemoryHigh=500M` уходит в reclaim, OOM не случается, `Restart=on-failure` не срабатывает, и служба перестаёт отвечать, оставаясь «живой» (так выглядел вечер 18.10: 548 МБ, `memory.pressure` 100 %, `NRestarts=0`). Сторож раз в 2 минуты проверяет `curl 127.0.0.1:49374/api/info`: три `000` подряд при `active` → `restart` + запись в журнал. Выключенную владельцем службу (`-Off`) не трогает. `TimeoutStopSec=30` в юните — чтобы задохнувшийся сервер умирал за 30 с, а не за дефолтные 90.
- **Бесплатные модели могут использоваться для обучения** → не давать агенту прод-секреты и приватные репозитории.
- Тонкость: голый `opencode` на боксе пытается поднять свой фоновый сервис на `:49374` и конфликтует с юнитом — CLI запускать с `--server http://127.0.0.1:49374` (это же путь для `opencode models|run|stats`).

### CI / автоматический деплой (build в CI, standalone-артефакт — с 2026-06-11)

С 2026-06-11 (mandate brain про общий бокс, план — `docs/plans/build-to-ci.md`) **сборка идёт в GitHub Actions**, бокс — runtime-only. После merge в `main`:

1. Workflow `CI` (`.github/workflows/ci.yml`) — **секрет-сканер**, typecheck, lint, test:int, build, E2E smoke.
2. Если зелёный — триггерится `Deploy to production`:
   - safety net: если в коммите новые `web/src/migrations/*.ts` — фейлит ДО билда (миграции применяются вручную через `/sql` ДО merge);
   - `npm ci` в раннере (Node 20 = мажор бокса; канонический lockfile — package-lock.json, как в ci.yml) → **SSH-туннель к прод-Postgres** (`-L 15432:127.0.0.1:5432`) → `STANDALONE_BUILD=1 npm run build:raw` — prerender читает живую прод-БД, как раньше on-box (ноль stale-окна, #011);
   - build-env из secret `GONBA_BUILD_ENV` (DATABASE_URL через туннель, PAYLOAD_SECRET, `NEXT_PUBLIC_*` — запекаются в бандл здесь);
   - артефакт (`.next/standalone` + static + public) → scp → `releases/<sha>` → симлинк `releases/current` → юнит идемпотентно из `deploy/systemd/gonba.service` → `systemctl restart gonba`; держим 3 релиза;
   - на боксе `git pull` (репо нужно таймерам vk-sync/media-cache и миграциям) + `npm install` только при изменении package-lock.json;
   - smoke-проверки: local health, CDN, контент-маркер главной.
3. **На падении** — выгружает `journalctl -u gonba` в output, **НЕ откатывается**. Разработчик заходит руками и чинит, потом перезапускает workflow через UI Actions → Deploy to production → Run workflow (опция `build_only` — обкатать сборку без деплоя).

**Один раз настроить secrets:**

```bash
# из локалки (где лежит ~/.ssh/id_ed25519_gonba_deploy — см. раздел «SSH deploy-key — ротация»)
gh secret set SSH_PRIVATE_KEY --repo Valstan/Gonba < ~/.ssh/id_ed25519_gonba_deploy
# GONBA_BUILD_ENV — dotenv для CI-сборки (DATABASE_URL=…@127.0.0.1:15432/gonba,
# PAYLOAD_SECRET, NEXT_PUBLIC_SERVER_URL, PAYLOAD_PUBLIC_SERVER_URL).
# Источник значений — /etc/gonba/gonba.env на боксе; значения не светить в чат/коммит.
gh secret set GONBA_BUILD_ENV --repo Valstan/Gonba < <(составить-файл)
# Адрес и пользователь бокса — тоже секретами (заведено 2026-08-30, PR #212).
# Значения берутся из ~/.ssh/config машины, где алиас GONBA уже настроен —
# в репозиторий они не попадают ни в каком виде.
printf '%s' "$(ssh -G GONBA | awk '/^hostname /{print $2}')" | gh secret set GONBA_SSH_HOST --repo Valstan/Gonba
printf '%s' "$(ssh -G GONBA | awk '/^user /{print $2}')"     | gh secret set GONBA_SSH_USER --repo Valstan/Gonba
```

**Почему хост и пользователь — секреты, а не переменные workflow.** Два независимых мотива, и второй важнее первого:

1. Репозиторий публичный с 17.08 — литерал в файле workflow сам по себе recon-поверхность.
2. **Раннер маскирует значение секрета в любой строке лога прогона.** Логи публичного репо публичны, а шаг `On failure — дамп журналов прода` печатает туда вывод с бокса. Замер 30.08 по настоящему логу упавшего прогона `32898071103`: **112 вхождений хостнейма**. Фильтр на удалённой стороне закрывает вывод команд, но **не** закрывает сообщения самого ssh-клиента (`connect to host … timed out`) — их печатает раннер, и перехватить их можно только маскировкой секрета. `vars` для этого **не подходят**: они печатаются в лог раскрытыми, маскируются только `secrets` (письмо brain 2026-08-29, pool #223).

Используется **изолированный** ed25519-ключ, авторизованный только на прод-сервере GONBA — не на других серверах разработчика. Утечка secret не открывает доступ к чужим серверам. См. раздел «SSH deploy-key — ротация» ниже про регулярную замену.

**Ручной trigger** (когда workflow_dispatch):
- Actions → Deploy to production → Run workflow → branch `main`.
- Используй после ручного фикса failure: пофиксил → push в main → CI прошёл → второй раз CI не нужен, дёрни deploy руками.

**Slash-команда `/reliz`** остаётся актуальной для ручного контроля (миграции, сложные релизы), но build-шаг теперь = «дождаться CI-деплоя», не safe-build. **`scripts/safe-build.sh` — только hot-fix-fallback** (ADR-0002 §8): он собирает в `web/.next`, которую runtime больше НЕ сервит — после аварийного on-box build надо ещё вернуть старый юнит (`WorkingDirectory=web`, `ExecStart=npm run start`) из бэкапа `~/gonba.service.bak-*`.

### Секрет-сканер в PR-гейте (gitleaks, с 2026-08-25)

Мандат brain 17.08 / 23.08 / 25.08. Репозиторий публичный с 2026-08-17, а живой VK-токен пролежал в отслеживаемом `seed-vk-source.sql` с 2026-04-14 — нашли его чужие глаза, а не наш гейт (G260).

| Что | Где |
|---|---|
| Правила | `.gitleaks.toml` в корне (195 дефолтных + свои: `vk-access-token`, `yandex-oauth-token`, `postgres-uri-inline-password`) |
| Запуск | шаг `Secret scan (gitleaks)` **внутри** required-джобы `web-quality` — branch protection применяет его без отдельной настройки required checks |
| Режим | `gitleaks dir .` (рабочее дерево), **не** `git`-режим: историю не переписываем, а скан истории делал бы гейт вечно красным |
| Место в пайплайне | сразу после checkout, до `npm ci` — чистый checkout = ровно отслеживаемые файлы, красный гейт не ждёт полной сборки |
| Отчёт | SARIF-артефакт `gitleaks-sarif` (заливается и при падении) |

**Два правила, без которых сканер не закрывает наш класс:**

- **По форме, а не по значению** (#191). Репозиторий публичный — deny-list с настоящим токеном опубликовал бы ровно то, что охраняет. В `.gitleaks.toml` не должно быть реальных секретов ни целиком, ни фрагментом, ни в allowlist.
- **Без ведущего `\b`** (G262). Токен внутри URL (`...?access_token=vk1.a....`) или приклеенный к соседнему символу обязан ловиться так же, как отдельно стоящий.

**Приёмка — подсадным того класса, который реально течёт** (#170); дефолтные 195 правил VK-токен не видят вовсе, поэтому «поставил gitleaks» без своего правила ничего бы не закрыл. Прогон 2026-08-25 (значения синтетические, генерились на месте):

| Случай | Ожидание | Факт |
|---|---|---|
| `vk1.a.` bare, как в seed-файле | 🔴 | пойман |
| `vk1.a.` внутри URL (`?access_token=`) | 🔴 | пойман |
| `vk1.a.` приклеен к слову (границы нет) | 🔴 | пойман |
| `y0__…` (Yandex OAuth) | 🔴 | пойман |
| Postgres URI с боевым паролем | 🔴 | пойман |
| `postgres:postgres@`, `your_password`, `generate_a_random_secret_here` | 🟢 | 0 находок |
| Отслеживаемое дерево на `HEAD` до правки | 🔴 | 1 находка — тот самый токен |
| Отслеживаемое дерево после правки | 🟢 | 0 находок |

Локальный прогон (та же версия, что в CI):

```bash
gitleaks dir . --config .gitleaks.toml --no-banner --redact
```

На dev-машине он дополнительно подсветит `web/.env` — это ожидаемо (файл gitignored и в репо попасть не может); в CI на чистом checkout его нет.

### SSH deploy-key — ротация

| Параметр | Значение |
|---|---|
| Файл (локально) | `~/.ssh/id_ed25519_gonba_deploy` |
| GH Action secret | `SSH_PRIVATE_KEY` в репо `Valstan/Gonba` |
| Авторизован на | `~/.ssh/authorized_keys` прод-сервера GONBA (алиас `GONBA`), больше нигде |
| **Создан** | **2026-08-10** (ротация; предыдущий — 2026-05-22) |
| **Отпечаток** | `SHA256:OEoHgIjGQkMf6UAi9Y19R5ObxkTVlwchibNnuvhkSHc` — публичная часть, идентифицирует ключ однозначно; comment вида `gonba-deploy@<машина>-<дата>` в репо не выписываем |
| **Период ротации** | **90 дней** |
| **Следующая ротация не позднее** | **2026-11-08** |

Команда `/start` проверяет возраст ключа: если осталось < 10 дней до дедлайна — выводит **🟡 напоминание о ротации** в отчёте сессии.

> Таблица выше — **основной** ключ (домашняя машина + GH Action secret `SSH_PRIVATE_KEY`), которым ходит CI-деплой. Создан 2026-05-22.

**Вторая dev-машина владельца** авторизована собственным keypair'ом (тот же путь к файлу, но своя пара) — он **НЕ** в GH secret, только локальный SSH. Деплой из CI ходит исключительно основным ключом из таблицы выше.

**Состав `authorized_keys` прода в репозиторий не выписываем** (recon-предохранитель, 2026-08-25): прежняя редакция перечисляла ключи поимённо, включая **чужие** CI-ключи соседей по общему боксу — то есть публиковала инфраструктуру других проектов в нашем публичном репо. Живой источник — сам файл на сервере:

```bash
ssh GONBA "cut -d' ' -f3 ~/.ssh/authorized_keys"   # только comment'ы, без ключевого материала
```

**Что важно знать security-аудиту, не заглядывая в список:** сервер — общий бокс, и в `authorized_keys` штатно лежат ключи **соседних проектов** и **вторых dev-машин владельца**. Незнакомый comment — это не автоматически компрометация: сверяй с владельцем, а не поднимай тревогу по факту незнакомого имени. Обратная сторона того же правила: раз списка в репо больше нет, **сверку делаем по живому файлу**, а не по копии в доке, которая всё равно протухала бы.

**Процедура ротации** (примерно 10 минут):

```bash
# 1. Сгенерить новую пару (старую затирает -y подтверждением)
ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519_gonba_deploy -N '' -C "gonba-deploy@$(hostname)-$(date +%Y%m%d)"

# 2. Залить публичный на прод
PUBKEY=$(cat ~/.ssh/id_ed25519_gonba_deploy.pub)
ssh GONBA "grep -qxF '$PUBKEY' ~/.ssh/authorized_keys || echo '$PUBKEY' >> ~/.ssh/authorized_keys"

# 3. Проверить новый ключ
ssh -o BatchMode=yes GONBA "echo OK"

# 4. Обновить GH secret (старый ключ пока НЕ трогаем — он страховка)
gh secret set SSH_PRIVATE_KEY --repo Valstan/Gonba < ~/.ssh/id_ed25519_gonba_deploy

# 5. Дождаться ПЕРВОГО ШТАТНОГО деплоя (от merge любого PR) и убедиться, что он зелёный.
#    Это и есть доказательство, что CI ходит новым ключом.
#    ⚠️ НЕ дёргать `gh workflow run deploy*` — ручной deploy-dispatch в deny-списке
#    (.claude/settings.json, G24: гонка деплоев → ChunkLoadError-outage).
gh run list --workflow=deploy-prod.yml --limit 1

# 6. Только после зелёного деплоя — убрать старый ключ (СПРОСИТЬ пользователя)
ssh GONBA "cp -a ~/.ssh/authorized_keys ~/.ssh/authorized_keys.bak-rotation-\$(date +%Y%m%d-%H%M%S) \
  && sed -i '/<comment старого ключа>/d' ~/.ssh/authorized_keys"
ssh -o BatchMode=yes GONBA "echo OK"   # перепроверить доступ ПОСЛЕ сноса

# 7. Обновить даты и отпечаток в этой таблице (Создан, Следующая ротация)
```

**Порядок важен** (проверено на ротации 2026-08-10): сначала новый ключ авторизуется и проверяется `BatchMode`-логином с явным `-i` (тот же путь, каким ходит CI), затем обновляется secret, и **только после зелёного штатного деплоя** сносится старый. Обратный порядок оставляет окно, в котором secret уже новый, а доказательства, что CI им ходит, ещё нет. Приватный ключ старой пары до этого момента держать в локальном бэкапе вне репо, после — удалить.

### Ротация 2026-12-08 — пара подготовлена, переключение ждёт владельца

**Что сделано 08.12 (сессия, открытая по `/start`):**

- **Новая пара создана** на машине PC79: `~/.ssh/id_ed25519_gonba_deploy_ci`
  (+ `.pub`), ed25519, **без пароля**, comment `gonba-deploy@PC79-20261208`,
  отпечаток **`SHA256:KzDhVWDEtpHUkl6jLkq/+rWOYHAcDH4VmdO4/OL0tdU`**.
  **Отклонение от шага 1 процедуры — и почему:** шаг 1 генерирует пару по
  каноническому пути `~/.ssh/id_ed25519_gonba_deploy`, но на PC79 этот путь
  занимает **локальный ключ второй машины** (`SHA256:n0eYW…`,
  `gonba-deploy@PC79-20260830`) — стирать его нельзя, это доступ этой машины к
  боксу, не CI-ключ. Поэтому CI-пара лежит под отдельным именем
  `..._deploy_ci`, а локальный ключ PC79 остался нетронутым. На **домашней
  машине (PC40)** канонический путь при следующей ротации заменится на новую
  пару (там он и лежит).
- **Публичная часть залита на бокс** и **проверена входом**: в
  `~/.ssh/authorized_keys` новая строка встречается **ровно один раз**; права
  `~/.ssh` 700 и `authorized_keys` 600 — как были. Проверка сделана тем же
  способом, каким ходит CI (`IdentitiesOnly` + `-i`):
  `ssh -o BatchMode=yes -o IdentitiesOnly=yes -i ~/.ssh/id_ed25519_gonba_deploy_ci
  GONBA` → `valstan` на `831d0ce99bdf` — **тот же пользователь и хост, что
  использует CI-деплой**.
- **Действующий ключ не сменился.** Таблица выше продолжает описывать ключ в
  GH-секрете `SSH_PRIVATE_KEY` (создан 2026-08-10, срок 2026-11-08 —
  **просрочен на 30 дней**): и переключение секрета, и снос старого ключа с
  бокса **не выполнены** (причины — ниже).

**Что осталось за владельцем (три шага, строго в этом порядке):**

1. **Переключить секрет** (на машине, где лежит новая пара):

   ```bash
   gh secret set SSH_PRIVATE_KEY --repo Valstan/Gonba < ~/.ssh/id_ed25519_gonba_deploy_ci
   ```

   Файл читается **байт в байт** (LF, без пароля) — так же, как CI пишет его в
   `~/.ssh/id_ed25519` (`printf '%s\n'`). **После этого обязателен зелёный
   штатный деплой** — он и есть доказательство, что CI ходит новым ключом
   (не дёргать `gh workflow run deploy*` — ручной dispatch в deny-списке, G24).
   **Откат, если что-то пойдёт не так:** приватный материал старой пары лежит
   **только** на домашней машине PC40 (`~/.ssh/id_ed25519_gonba_deploy`), оттуда
   секрет восстанавливается той же командой.
2. **Снять старый ключ с бокса** — только после зелёного деплоя (порядок
   проверен на ротации 2026-08-10): бэкап `authorized_keys` → удаление строки
   `gonba-deploy@PC40-20260810` → перепроверка входа. **Не трогать**
   `gonba-deploy@PC79-20260830` (локальный доступ второй машины) и
   `gonba-deploy@COMPUTER-20261008` (ключ, происхождение которого нам неизвестно
   — сверить с владельцем, это его шаг).
3. **Удалить старую приватную часть на PC40** — ротация не завершена, пока
   старый материал живёт.

**Почему переключение секрета не сделала сессия:** запись в GH-секрет в этой
среде закрыта гейтом прав (`HOST_CAPABILITY_UNAVAILABLE` — хост не может
показать запрос подтверждения); штатного обходного пути (коннектора) нет, а
обходить гейт через другой вызов не будем. Это **шаг владельца**, а не «не
успели».

См. также cross-project pool: [`../brain_matrica/cross-project-ideas/ideas/002-ssh-deploy-key-rotation.md`](../../brain_matrica/cross-project-ideas/ideas/002-ssh-deploy-key-rotation.md) (meta-репо [`brain_matrica`](https://github.com/Valstan/brain_matrica)).

### Docker (локально)

`web/docker-compose.yml` поднимает:

- Node.js приложение
- Postgres 16

Запуск:

```bash
cd /home/valstan/GONBA/web
cp .env.example .env
docker compose up
```

## Важные правила разработки (Payload CMS)

Следовать правилам из `web/AGENTS.md`:

- **Типизация**: TypeScript-first, после изменений схем запускать `generate:types`
- **Безопасность Local API**: при `user` всегда ставить `overrideAccess: false`
- **Hooks**: всегда передавать `req` в вложенные операции
- **Предотвращение циклов**: использовать `context` флаги
- **Компоненты**: после изменений UI — `generate:importmap`

## Нюансы и особенности

- Админка Payload живет в том же Next.js приложении.
- Для Yandex.Disk API используются отдельные маршруты `/yadisk-api/*`.
- Роли в `requireAdmin`: `admin` и `manager`.
- Медиа из Payload сохраняется на Yandex.Disk (после ADR-0001 Implemented 2026-05-22 — Я.Диск primary, локалка = TTL-кэш через `/api/media/file/[id]` proxy).
- Для защитной миграции orphan-записей без `yandexPath` — `npm run media:migrate-yadisk` (idempotent, поддерживает `--dry`).
- Превью для файлов Диска отдается через `/yadisk-api/preview` (иначе приватные ссылки дают 403).
- Для корректной работы `next/image` на проде должен быть задан `NEXT_PUBLIC_SERVER_URL` (домен продакшена).
- Для защиты от ручных перемещений на Диске медиа периодически сверяется по `resource_id` (на чтении документа).
- Проект уже содержит интеграции и готовые сервисы — **не создавать новые велосипеды**, сначала искать существующую реализацию в `web/src/server/`, `web/src/endpoints/`, `web/src/utilities/`.
- `sudo` **беспарольный** и его можно использовать.
- Перед каждым релизом **желательно прогонять тесты** (`npm test`).
- Для стабильных релизов использовать чеклист: `docs/RELEASE_STABILITY_CHECKLIST.md`.
- После значимых изменений в структуре проекта **обновлять эту документацию**, чтобы сохранять актуальную линию разработки.

