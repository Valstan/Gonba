import { getServerSideSitemap } from 'next-sitemap'
import { getPayload } from 'payload'
import config from '@payload-config'
import { unstable_cache } from 'next/cache'

import { buildSitemapEntries, getServerSideURL, sitemapFindArgs, SITEMAPS } from '@/utilities/sitemap'

/**
 * Карта страниц сайта.
 *
 * Параметры выборки, адрес и тег кэша — из общего слоя карт (`utilities/
 * sitemap.ts`); раньше маршрут был третьей копией одних и тех же правил.
 */
const getPagesSitemap = unstable_cache(
  async () => {
    const payload = await getPayload({ config })

    const results = await payload.find({
      collection: 'pages',
      ...sitemapFindArgs(),
    })

    const dateFallback = new Date().toISOString()

    // Статические разделы, у которых нет документа в коллекции `pages`. Список
    // сверен с `llms.txt` — тем, что сайт сам объявляет своими разделами; иначе
    // карта и llms.txt расходятся, и половина сайта не видна ни людям, ни ИИ.
    // `/projects` сюда не входит: он отдаёт 308 на якорь `/#projects`.
    const defaultSitemap = ['/search', '/posts', '/usadba', '/events', '/services', '/shop', '/oblako'].map(
      (path) => ({
        loc: `${getServerSideURL().replace(/\/+$/, '')}${path}`,
        lastmod: dateFallback,
      }),
    )

    const sitemap = buildSitemapEntries(results.docs, {
      baseUrl: getServerSideURL(),
      rootSlug: 'home',
      fallbackDate: dateFallback,
    })

    return [...defaultSitemap, ...sitemap]
  },
  [SITEMAPS.pages.tag],
  {
    tags: [SITEMAPS.pages.tag],
  },
)

export async function GET() {
  const sitemap = await getPagesSitemap()

  return getServerSideSitemap(sitemap)
}
