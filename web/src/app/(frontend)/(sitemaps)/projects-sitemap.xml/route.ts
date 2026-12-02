import { getServerSideSitemap } from 'next-sitemap'
import { getPayload } from 'payload'
import config from '@payload-config'
import { unstable_cache } from 'next/cache'

import { buildSitemapEntries, getServerSideURL, sitemapFindArgs, SITEMAPS } from '@/utilities/sitemap'

/**
 * Карта проектов сайта.
 *
 * **Почему карта замирала.** Кэш этой карты помечен тегом
 * `projects-sitemap`, и его должен был сбрасывать хук ревалидации проектов —
 * но тег в хуке не был прописан (у записей и страниц был). Запись в кэше без
 * `revalidate` живёт до инвалидации по тегу, поэтому после первого запроса
 * карта переставала меняться: новый проект в неё не попадал, а удалённый или
 * снятый с публикации — оставался навсегда. Тег теперь общий и один
 * (`utilities/sitemap.ts` → `SITEMAPS.projects.tag`), и его сбрасывает хук
 * проектов.
 */
const getProjectsSitemap = unstable_cache(
  async () => {
    const payload = await getPayload({ config })

    const results = await payload.find({
      collection: 'projects',
      ...sitemapFindArgs(),
    })

    const dateFallback = new Date().toISOString()

    return buildSitemapEntries(results.docs, {
      baseUrl: getServerSideURL(),
      pathPrefix: '/projects',
      fallbackDate: dateFallback,
    })
  },
  [SITEMAPS.projects.tag],
  {
    tags: [SITEMAPS.projects.tag],
  },
)

export async function GET() {
  const sitemap = await getProjectsSitemap()

  return getServerSideSitemap(sitemap)
}
