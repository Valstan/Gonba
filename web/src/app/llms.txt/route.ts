import { SITE } from '@/seo/site'
import { getServerSideURL } from '@/utilities/getURL'
import { SITEMAP_FILES, SITEMAP_INDEX_FILE } from '@/utilities/sitemap'

/**
 * /llms.txt — карта сайта для ИИ-краулеров (cross-project pool #051 — GEO).
 * Лежит в КОРНЕ app/ (не в route-group) — иначе не сгенерируется (см. GOTCHA G12).
 * Статическая отдача из единого конфига фактов SITE → фактологичность + ноль БД.
 *
 * **Список карт — общий.** Он берётся из `utilities/sitemap.ts`, где лежит
 * рядом с тегами кэша и с адресом. Раньше список был написан здесь руками, и
 * он **разошёлся** с тем, что сайт объявляет краулерам в `robots.txt`: карта
 * проектов в `robots.txt` была, а здесь — нет. Комментарий в
 * `pages-sitemap.xml` прямо требует, чтобы карта и llms.txt не расходились
 * («иначе половина сайта не видна ни людям, ни ИИ») — расхождение было ровно
 * в этом.
 */
export const dynamic = 'force-static'
export const revalidate = 86400

export function GET(): Response {
  const url = getServerSideURL()
  const abs = (path: string) => `${url}${path === '/' ? '' : path}`

  const body = [
    `# ${SITE.name} (${SITE.shortName})`,
    '',
    `> ${SITE.description}`,
    '',
    `Сайт: ${url} · Язык: русский · Регион: ${SITE.addressRegion}, Россия.`,
    '',
    '## Разделы',
    ...SITE.sections.map((s) => `- [${s.title}](${abs(s.path)}): ${s.desc}`),
    '',
    '## Карты сайта',
    `- ${url}${SITEMAP_INDEX_FILE}`,
    ...SITEMAP_FILES.map((file) => `- ${url}${file}`),
    '',
  ].join('\n')

  return new Response(body, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600, s-maxage=86400',
    },
  })
}
