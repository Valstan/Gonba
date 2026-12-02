// eslint-disable-next-line @typescript-eslint/no-require-imports -- этот файл читается пакетом next-sitemap через `require` (CommonJS), ESM-импорт здесь невозможен
const { getServerSideURL, SITEMAP_FILES } = require('./src/utilities/siteFacts.cjs')

const SITE_URL = getServerSideURL()

/**
 * Сборочная часть карт сайта: корневой индекс + `robots.txt`.
 *
 * **Адрес и список карт — из общего модуля** (`src/utilities/siteFacts.cjs`).
 * Раньше здесь стояла своя копия: `NEXT_PUBLIC_SERVER_URL ||
 * VERCEL_PROJECT_PRODUCTION_URL || 'https://example.com'`. Запасной адрес был
 * **чужим доменом** — сайт без `NEXT_PUBLIC_SERVER_URL` объявлял бы краулерам
 * карту с адресами на example.com, тогда как его собственные канонические URL
 * (канон — `utilities/getURL.ts`) указывали на localhost. Теперь правило одно.
 *
 * **`generateIndexSitemap: true` — корневой файл это индекс, а не urlset.**
 * Без него `next-sitemap` собирал urlset из маршрутов манифеста сборки, а
 * список `exclude` (`/*` — это шаблон «любой путь») исключал из него вообще
 * всё: urlset выходил пустым, и набор карт оказывался пустым ⇒ пакет не писал
 * файл вовсе, и на проде оставался **закоммиченный сид** `public/sitemap.xml`
 * с адресами `http://localhost:3000`. Поисковик получал индекс, где все три
 * карты — на localhost. С индексом файл пишется сборкой и содержит адреса
 * боевого домена; `robots.txt` при этом объявляет и сам индекс, и три карты.
 *
 * @type {import('next-sitemap').IConfig}
 */
module.exports = {
  siteUrl: SITE_URL,
  generateRobotsTxt: true,
  generateIndexSitemap: true,
  exclude: ['/posts-sitemap.xml', '/pages-sitemap.xml', '/projects-sitemap.xml', '/*', '/posts/*'],
  robotsTxtOptions: {
    policies: [
      { userAgent: '*', allow: '/', disallow: '/admin/*' },
      // Явно пускаем ИИ-ботов (GEO, cross-project pool #051): обнаружимость и
      // цитируемость контента у нейросетей. /admin закрыт для всех.
      { userAgent: 'GPTBot', allow: '/', disallow: '/admin/*' },
      { userAgent: 'OAI-SearchBot', allow: '/', disallow: '/admin/*' },
      { userAgent: 'ChatGPT-User', allow: '/', disallow: '/admin/*' },
      { userAgent: 'ClaudeBot', allow: '/', disallow: '/admin/*' },
      { userAgent: 'Claude-Web', allow: '/', disallow: '/admin/*' },
      { userAgent: 'anthropic-ai', allow: '/', disallow: '/admin/*' },
      { userAgent: 'PerplexityBot', allow: '/', disallow: '/admin/*' },
      { userAgent: 'Google-Extended', allow: '/', disallow: '/admin/*' },
      { userAgent: 'YandexBot', allow: '/', disallow: '/admin/*' },
    ],
    additionalSitemaps: SITEMAP_FILES.map((file) => `${SITE_URL}${file}`),
  },
}
