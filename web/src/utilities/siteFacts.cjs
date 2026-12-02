/**
 * Факты о сайте, которые нужны И рантайму (код приложения на TypeScript), И
 * сборочному конфигу (`next-sitemap.config.cjs`, CommonJS).
 *
 * **Почему файл `.cjs`, а не `.ts`.** Сборочный конфиг читается пакетом
 * `next-sitemap` через `require` — это CommonJS, и TypeScript-модуль он не
 * потянет. Обратная сторона медали: если оставить этот файл на TypeScript, то
 * сборочная часть продолжит выводить адрес и список карт **сама** — а это ровно
 * та расхождённость, ради которой модуль и заведён: «два значения одного факта
 * разъезжаются, и никто об этом не узнаёт». `.cjs` читают оба: `require` из
 * Node и импорт из TypeScript (проверено: `tsc --noEmit`, `payload
 * generate:types`, vitest).
 *
 * **Что здесь живёт и почему именно здесь.**
 *
 * 1. **Базовый адрес сайта.** Раньше он выводился в четырёх местах, причём
 *    по-разному: `utilities/getURL.ts` (канон сайта — им пользуются
 *    `metadataBase`, канонические URL, JSON-LD, `/llms.txt`, CORS Payload),
 *    три карты сайта и `next-sitemap.config.cjs` — каждая со своей копией.
 *    Расхождения были не косметические: у карт и у сборочного конфига
 *    запасной адрес — `https://example.com`, то есть **чужой домен**, а у
 *    канона сайта — `http://localhost:3000`. Сайт без
 *    `NEXT_PUBLIC_SERVER_URL` объявлял бы поисковикам карту с адресами на
 *    example.com, а сам отдавал бы канонические URL на localhost — сайт
 *    противоречил бы сам себе.
 *
 * 2. **Список карт и их теги кэша.** Файл карты и тег кэша — это два
 *    представления одного факта («какая карта у коллекции»), и раньше они
 *    жили в разных файлах: тег — в хуках ревалидации коллекций, файл — в
 *    `next-sitemap.config.cjs` и в `/llms.txt`. Из-за этого карта проектов и
 *    осталась без инвалидации (см. `collections/Projects/hooks/
 *    revalidateProject.ts`): тег никто не сбрасывал, и карта замирала.
 *
 * Модуль намеренно без `server-only` и без зависимостей: его тянет и цепочка
 * `payload.config.ts` (хуки коллекций), которая исполняется вне Next-сборки.
 */

/**
 * Приводит адрес к абсолютному виду: добавляет схему, если её нет.
 *
 * **Зачем.** Vercel отдаёт в `VERCEL_PROJECT_PRODUCTION_URL` уже готовый
 * абсолютный URL (`https://project.vercel.app`), а в каноне сайта к нему
 * добавлялась схема второй раз — получалось `https://https://…`. Ветка
 * мёртвая для этого проекта (прод — VPS, а не Vercel), но расхождение было
 * живым: карты сайта адрес брали «как есть», а канон сайта — «со схемой».
 * Теперь обе ветки пользуются одним правилом.
 */
function withScheme(url) {
  return /^https?:\/\//i.test(url) ? url : `https://${url}`
}

/**
 * Базовый публичный адрес сайта — канон.
 *
 * Поведение прежнее, кроме одного: адрес Vercel больше не получает вторую
 * схему (см. `withScheme`). На проде (`NEXT_PUBLIC_SERVER_URL` задан) —
 * ноль изменений.
 */
function getServerSideURL() {
  if (process.env.NEXT_PUBLIC_SERVER_URL) {
    return process.env.NEXT_PUBLIC_SERVER_URL
  }

  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return withScheme(process.env.VERCEL_PROJECT_PRODUCTION_URL)
  }

  return 'http://localhost:3000'
}

/**
 * Карты сайта: файл + тег кэша, одним фактом.
 *
 * `tag` — это тег `unstable_cache` в маршруте карты И тег, который сбрасывает
 * хук ревалидации коллекции. Одно место — значит, карта не может «забыть»
 * свой тег (ровно эта забывка и оставила карту проектов замороженной).
 */
const SITEMAPS = {
  pages: { file: '/pages-sitemap.xml', tag: 'pages-sitemap' },
  posts: { file: '/posts-sitemap.xml', tag: 'posts-sitemap' },
  projects: { file: '/projects-sitemap.xml', tag: 'projects-sitemap' },
}

/** Корневая карта — индекс карт (её генерирует сборка, `next-sitemap.config.cjs`). */
const SITEMAP_INDEX_FILE = '/sitemap.xml'

/** Файлы карт в порядке объявления (без корневого индекса). */
const SITEMAP_FILES = Object.values(SITEMAPS).map((sitemap) => sitemap.file)

module.exports = {
  getServerSideURL,
  withScheme,
  SITEMAPS,
  SITEMAP_FILES,
  SITEMAP_INDEX_FILE,
}
