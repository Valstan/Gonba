import { getServerSideSitemap } from 'next-sitemap'
import { getPayload } from 'payload'
import config from '@payload-config'
import { unstable_cache } from 'next/cache'

import { buildSitemapEntries, getServerSideURL, sitemapFindArgs, SITEMAPS } from '@/utilities/sitemap'

/**
 * Карта записей сайта.
 *
 * Параметры выборки, адрес и тег кэша берутся из общего слоя карт сайта
 * (`utilities/sitemap.ts`) — раньше каждый из трёх маршрутов был своей копией,
 * и копии разошлись: у карты проексов не сбрасывался тег (карта замирала), а
 * во всех трёх стоял `limit: 1000`, который `pagination: false` не снимает
 * (хвост молча выпадал из карты).
 */
const getPostsSitemap = unstable_cache(
  async () => {
    const payload = await getPayload({ config })

    const results = await payload.find({
      collection: 'posts',
      ...sitemapFindArgs(),
    })

    const dateFallback = new Date().toISOString()

    return buildSitemapEntries(results.docs, {
      baseUrl: getServerSideURL(),
      pathPrefix: '/posts',
      fallbackDate: dateFallback,
    })
  },
  [SITEMAPS.posts.tag],
  {
    tags: [SITEMAPS.posts.tag],
  },
)

export async function GET() {
  const sitemap = await getPostsSitemap()

  return getServerSideSitemap(sitemap)
}
