import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import type { MediaUsage } from '@/server/media-usage/findMediaUsage'
import { toUsageEntries } from '@/server/media-usage/usageLookup'

/**
 * Промт КАРМАНА #943 — «безопасное обслуживание». Проверка «где используется
 * файл» на Яндекс.Диске: **места использования находятся**, а правило «где
 * живёт медиа» живёт в одном месте.
 *
 * **Что было сломано.**
 *
 *   1. **Проверка не работала никогда.** `usageLookup.ts` искал места
 *      использования **своей** картой путей через `payload.find` с `where`, и
 *      первый же запрос падал: пути к медиа внутри блоков страницы через
 *      `where` не выражаются (`QueryError: The following paths cannot be
 *      queried`), а richtext-отбор падал на SQL (`ilike` по `jsonb` — такого
 *      оператора в Postgres нет). Итог — `/yadisk-api/usage` отдавал **500 на
 *      любой запрос с непустым `paths`**.
 *   2. **Две карты «где живёт медиа».** `sources.ts` (движок safe-delete) и
 *      `USAGE_LOOKUP_COLLECTIONS` (поиск на Диске) отвечали на один вопрос по
 *      -разному, и разошлись: движок знал про блоки страниц, а вторая карта —
 *      нет.
 *
 * Правило теперь одно — `sources.ts` + движок `findMediaUsage.ts`. Ответ
 * маршрута (`{ usages: UsageEntry[] }`) прежний; ссылки — абсолютные, как и
 * были.
 */

const BASE = 'https://site.example'

const pageUsage = (over: Partial<MediaUsage> = {}): MediaUsage => ({
  collection: 'pages',
  label: 'Страница',
  isGlobal: false,
  docId: 900001,
  title: 'Про нас',
  slug: 'about',
  fields: ['Hero'],
  adminUrl: '/admin/collections/pages/900001',
  frontendUrl: '/about',
  ...over,
})

describe('#943 — ответ проверки: контракт прежний, ссылки абсолютные', () => {
  it('документ: коллекция, id, заголовок, slug, админка и сайт', () => {
    expect(toUsageEntries([pageUsage()], BASE)).toEqual([
      {
        collection: 'pages',
        id: 900001,
        title: 'Про нас',
        slug: 'about',
        adminUrl: `${BASE}/admin/collections/pages/900001`,
        frontendUrl: `${BASE}/about`,
      },
    ])
  })

  it('домашняя страница живёт по «/», а не по «/home»', () => {
    const [entry] = toUsageEntries(
      [pageUsage({ slug: 'home', title: 'Главная', frontendUrl: '/home' })],
      BASE,
    )

    expect(entry?.frontendUrl).toBe(`${BASE}/`)
  })

  it('глобал отдаётся ключом Payload и назван как в админке', () => {
    const [entry] = toUsageEntries(
      [
        {
          collection: 'home_carousel',
          label: 'Карусель (глобал)',
          isGlobal: true,
          docId: null,
          title: 'Карусель (глобал)',
          slug: null,
          fields: ['Центр карусели'],
          adminUrl: '/admin/globals/homeCarousel',
          frontendUrl: null,
        },
      ],
      BASE,
    )

    expect(entry).toEqual({
      collection: 'homeCarousel',
      id: 'homeCarousel',
      title: 'Меню-карусель',
      adminUrl: `${BASE}/admin/globals/homeCarousel`,
      frontendUrl: `${BASE}/`,
    })
  })

  it('коллекция без адреса на сайте: ссылка на сайт не выдумывается', () => {
    const [entry] = toUsageEntries(
      [
        {
          collection: 'vkImportQueue',
          label: 'Очередь VK',
          isGlobal: false,
          docId: 42,
          title: 'Импорт №42',
          slug: null,
          fields: ['Обложка'],
          adminUrl: '/admin/collections/vkImportQueue/42',
          frontendUrl: null,
        },
      ],
      BASE,
    )

    expect(entry?.frontendUrl).toBeUndefined()
    expect(entry?.adminUrl).toBe(`${BASE}/admin/collections/vkImportQueue/42`)
  })

  it('документ без заголовка и slug — без выдуманных подписей', () => {
    const [entry] = toUsageEntries([pageUsage({ title: null, slug: null })], BASE)

    expect(entry?.title).toBeUndefined()
    expect(entry?.slug).toBeUndefined()
    expect(entry?.frontendUrl).toBeUndefined()
  })
})

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = path.resolve(HERE, '../..')
const SRC = path.join(WEB_ROOT, 'src')

const read = (...parts: string[]): string => readFileSync(path.join(SRC, ...parts), 'utf8')

/**
 * Убирает комментарии, чтобы гвард смотрел на **код**, а не на текст:
 * в докстрингах объясняется, какие правила были до правки, — и это выглядело
 * бы как нарушение.
 */
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1')

const LOOKUP = ['server', 'media-usage', 'usageLookup.ts']
const ENGINE = ['server', 'media-usage', 'findMediaUsage.ts']
const SOURCES = ['server', 'media-usage', 'sources.ts']

describe('#943 — правило «где живёт медиа» живёт в одном месте', () => {
  it('в модуле поиска больше нет своей карты путей', () => {
    const text = stripComments(read(...LOOKUP))

    expect(
      text.includes('USAGE_LOOKUP_COLLECTIONS'),
      'В модуле поиска снова появилась своя карта «где живёт медиа». Правило должно ' +
        'быть одно — в `sources.ts`, как в safe-delete.',
    ).toBe(false)
  })

  it('в модуле поиска нет рукописного richtext-отбора (он падал на SQL)', () => {
    const text = stripComments(read(...LOOKUP))

    expect(
      /like:\s*`?\$\{/.test(text) || /\blike:\s*'/.test(text),
      'Рукописный отбор по richtext через `like` по jsonb: в Postgres нет оператора ' +
        '`ilike` для jsonb — запрос падает, и проверка не работает вовсе.',
    ).toBe(false)
  })

  it('места использования ищет движок — по общей карте', () => {
    const text = stripComments(read(...LOOKUP))

    expect(text).toContain('findMediaUsagesByIds')
  })

  it('движок умеет считать места использования для набора id одним запросом', () => {
    const text = stripComments(read(...ENGINE))

    expect(text).toContain('findMediaUsagesByIds')
    expect(text).toContain('= ANY($1::int[])')
  })

  it('карта движка покрывает места, которые where-пути не выражали (блоки страницы)', () => {
    const text = read(...SOURCES)

    expect(text).toContain('pages_blocks_gallery_items')
    expect(text).toContain('pages_blocks_media_block_items')
    expect(text).toContain('pages_blocks_testimonials_items')
  })

  it('движок и поиск на Диске читают одну и ту же карту источников', () => {
    expect(existsSync(path.join(SRC, ...SOURCES))).toBe(true)
    expect(stripComments(read(...ENGINE))).toContain("from './sources'")
    expect(stripComments(read(...LOOKUP))).toContain("from './sources'")
  })
})
