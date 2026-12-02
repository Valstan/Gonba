import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/**
 * Промт КАРМАНА #872 — «безопасное обслуживание». Слой карт сайта: общее
 * место, параметры выборки и адрес сайта.
 *
 * Поведение хуков ревалидации проверяется отдельно — в
 * `safe-maintenance-872-sitemap-hooks.int.spec.ts`: там только настоящий хук,
 * без импорта новых модулей, чтобы на старом коде падать **по утверждению**.
 *
 * **Что было сломано в этом слое.**
 *
 *   1. В выборке для карт стоял `limit: 1000`, который `pagination: false`
 *      **не снимает** (в Payload явный `limit` побеждает: `find` считает
 *      `limit = args.limit ?? (pagination ? 10 : 0)`). Хвост карты — записи
 *      сверх тысячи — молча выпадал, без единой ошибки в логах.
 *   2. Адрес сайта выводился в четырёх местах, причём в картах и в сборочном
 *      конфиге запасным адресом был **чужой домен** `https://example.com`, а у
 *      канона сайта — `http://localhost:3000`. Сайт без
 *      `NEXT_PUBLIC_SERVER_URL` объявлял бы карту с адресами на example.com и
 *      сам себе противоречил.
 *   3. Набор карт, который сайт объявляет наружу, был написан руками в
 *      `/llms.txt` и в сборочном конфиге — и разошёлся.
 */

import {
  buildSitemapEntries,
  getServerSideURL,
  sitemapFindArgs,
  SITEMAPS,
  SITEMAP_FILES,
  SITEMAP_INDEX_FILE,
} from '@/utilities/sitemap'

describe('#872 — в выборке для карты нет молчаливого ограничения', () => {
  it('параметры выборки не содержат limit', () => {
    const args = sitemapFindArgs() as Record<string, unknown>

    expect(args).not.toHaveProperty('limit')
    expect(args.pagination).toBe(false)
    expect(args.draft).toBe(false)
    expect(args.overrideAccess).toBe(false)
    expect(args.where).toEqual({ _status: { equals: 'published' } })
    expect(args.select).toEqual({ slug: true, updatedAt: true })
  })

  it('выборка берёт только опубликованные документы', () => {
    expect(sitemapFindArgs().where).toEqual({ _status: { equals: 'published' } })
  })
})

describe('#872 — записи карты собираются одинаково', () => {
  const docs = [
    { slug: 'first', updatedAt: '2026-12-01T10:00:00.000Z' },
    { slug: 'second', updatedAt: null },
    { slug: null, updatedAt: '2026-12-01T10:00:00.000Z' },
    { slug: '', updatedAt: '2026-12-01T10:00:00.000Z' },
  ]

  it('адрес и дата собираются по правилу, документ без slug пропускается', () => {
    const entries = buildSitemapEntries(docs, {
      baseUrl: 'https://example.site',
      pathPrefix: '/posts',
      fallbackDate: '2026-12-02T00:00:00.000Z',
    })

    expect(entries).toEqual([
      { loc: 'https://example.site/posts/first', lastmod: '2026-12-01T10:00:00.000Z' },
      { loc: 'https://example.site/posts/second', lastmod: '2026-12-02T00:00:00.000Z' },
    ])
  })

  it('домашняя страница живёт по корню', () => {
    const entries = buildSitemapEntries([{ slug: 'home', updatedAt: null }], {
      baseUrl: 'https://example.site',
      rootSlug: 'home',
      fallbackDate: '2026-12-02T00:00:00.000Z',
    })

    expect(entries).toEqual([
      { loc: 'https://example.site/', lastmod: '2026-12-02T00:00:00.000Z' },
    ])
  })

  it('хвостовой слеш в базовом адресе не даёт «//» в адресе карты', () => {
    const entries = buildSitemapEntries([{ slug: 'first', updatedAt: null }], {
      baseUrl: 'https://example.site/',
      pathPrefix: '/posts',
      fallbackDate: '2026-12-02T00:00:00.000Z',
    })

    expect(entries[0].loc).toBe('https://example.site/posts/first')
  })
})

describe('#872 — адрес сайта выводится по одному правилу', () => {
  const originalServer = process.env.NEXT_PUBLIC_SERVER_URL
  const originalVercel = process.env.VERCEL_PROJECT_PRODUCTION_URL

  beforeEach(() => {
    delete process.env.NEXT_PUBLIC_SERVER_URL
    delete process.env.VERCEL_PROJECT_PRODUCTION_URL
  })

  afterEach(() => {
    if (originalServer === undefined) delete process.env.NEXT_PUBLIC_SERVER_URL
    else process.env.NEXT_PUBLIC_SERVER_URL = originalServer
    if (originalVercel === undefined) delete process.env.VERCEL_PROJECT_PRODUCTION_URL
    else process.env.VERCEL_PROJECT_PRODUCTION_URL = originalVercel
  })

  it('боевой адрес из NEXT_PUBLIC_SERVER_URL — как есть', () => {
    process.env.NEXT_PUBLIC_SERVER_URL = 'https://site.ru'

    expect(getServerSideURL()).toBe('https://site.ru')
  })

  it('без адреса — localhost, а не чужой домен', () => {
    expect(getServerSideURL()).toBe('http://localhost:3000')
    expect(getServerSideURL()).not.toContain('example.com')
  })

  it('адрес Vercel не получает вторую схему', () => {
    process.env.VERCEL_PROJECT_PRODUCTION_URL = 'https://project.vercel.app'

    expect(getServerSideURL()).toBe('https://project.vercel.app')
  })

  it('адрес Vercel без схемы получает её один раз', () => {
    process.env.VERCEL_PROJECT_PRODUCTION_URL = 'project.vercel.app'

    expect(getServerSideURL()).toBe('https://project.vercel.app')
  })
})

describe('#872 — набор карт один', () => {
  it('у каждой карты свой файл и свой тег, и тег выводится из имени файла', () => {
    expect(SITEMAP_FILES).toEqual([
      '/pages-sitemap.xml',
      '/posts-sitemap.xml',
      '/projects-sitemap.xml',
    ])

    for (const sitemap of Object.values(SITEMAPS)) {
      expect(sitemap.tag).toBe(sitemap.file.replace(/^\//, '').replace(/\.xml$/, ''))
    }
  })

  it('корневая карта — индекс, а не одна из динамических', () => {
    expect(SITEMAP_INDEX_FILE).toBe('/sitemap.xml')
    expect(SITEMAP_FILES).not.toContain(SITEMAP_INDEX_FILE)
  })
})
