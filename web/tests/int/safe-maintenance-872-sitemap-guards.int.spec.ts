import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * Промт КАРМАНА #872 — «безопасное обслуживание». Сторожевые гварды слоя карт.
 *
 * Файл **не импортирует** ничего нового из приложения — он смотрит в исходники
 * и в сборочный конфиг. Поэтому на старом коде он падает не «модуль не найден»,
 * а **по утверждениям**: видно, где именно правило продублировано.
 *
 * Что он охраняет:
 *   1. базовый адрес сайта выводится в одном месте (иначе карта и канон сайта
 *      разъедутся, а запасной адрес снова станет чужим доменом);
 *   2. в выборке для карт нет молчаливого `limit` (Payload не снимает его
 *      флагом `pagination: false` — хвост молча выпадал бы из карты);
 *   3. теги карт в хуках ревалидации и в маршрутах карт — одни и те же
 *      (именно эта забывка оставила карту проектов замороженной);
 *   4. корневой `/sitemap.xml` — индекс карт (иначе на проде остаётся
 *      закоммиченный сид с адресами localhost);
 *   5. набор карт, который сайт объявляет наружу, один: robots.txt, llms.txt и
 *      сборочный конфиг называют одно и то же.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = path.resolve(HERE, '../..')
const SRC = path.join(WEB_ROOT, 'src')

const require = createRequire(import.meta.url)

const read = (...parts: string[]): string => readFileSync(path.join(SRC, ...parts), 'utf8')

/**
 * Убирает комментарии, чтобы гвард смотрел на **код**, а не на текст.
 *
 * Без этого гвард ловил сам себя: в докстрингах объясняется, какие правила
 * были до правки (`limit: 1000`, `NEXT_PUBLIC_SERVER_URL`), — и это выглядело
 * как нарушение. Комментарий — не правило; правило — то, что исполняется.
 */
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1')

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules' || entry === '.next') continue
      walk(full, out)
    } else if (/\.(ts|tsx|cjs|mjs|js)$/.test(entry)) {
      out.push(full)
    }
  }
  return out
}

const SITEMAP_ROUTES = [
  ['app', '(frontend)', '(sitemaps)', 'pages-sitemap.xml', 'route.ts'],
  ['app', '(frontend)', '(sitemaps)', 'posts-sitemap.xml', 'route.ts'],
  ['app', '(frontend)', '(sitemaps)', 'projects-sitemap.xml', 'route.ts'],
]

describe('#872 — базовый адрес сайта выводится в одном месте', () => {
  it('в слое карт сайта адрес не выводится — он берётся из общего модуля', () => {
    const layer: string[] = [
      ...SITEMAP_ROUTES.map((parts) => parts.join('/')),
      'app/llms.txt/route.ts',
    ]

    const offenders: string[] = []
    for (const relative of layer) {
      const text = stripComments(readFileSync(path.join(SRC, relative), 'utf8'))
      if (text.includes('NEXT_PUBLIC_SERVER_URL') || text.includes('VERCEL_PROJECT_PRODUCTION_URL')) {
        offenders.push(relative)
      }
    }

    expect(
      offenders,
      'Слой карт выводит адрес сам: карта может объявить другой домен, чем ' +
        'канонические URL страниц (раньше запасным адресом был чужой ' +
        'example.com).\n' +
        offenders.join('\n'),
    ).toEqual([])
  })

  it('запасной серверный адрес выводится только в siteFacts.cjs', () => {
    const offenders: string[] = []
    for (const file of walk(SRC)) {
      const relative = path.relative(WEB_ROOT, file).replace(/\\/g, '/')
      if (relative === 'src/utilities/siteFacts.cjs') continue
      const text = stripComments(readFileSync(file, 'utf8'))
      if (text.includes('http://localhost:3000')) {
        offenders.push(relative)
      }
    }

    expect(
      offenders,
      'Своя копия запасного адреса: карта и канон сайта разъедутся.\n' +
        offenders.join('\n'),
    ).toEqual([])
  })

  it('сборочный конфиг берёт адрес из общего модуля, а не выводит свой', () => {
    const raw = readFileSync(path.join(WEB_ROOT, 'next-sitemap.config.cjs'), 'utf8')
    const config = stripComments(raw)

    expect(config).toContain("require('./src/utilities/siteFacts.cjs')")
    expect(config).not.toContain('NEXT_PUBLIC_SERVER_URL')
    expect(config).not.toContain('example.com')
  })
})

describe('#872 — в выборке для карты нет молчаливого ограничения', () => {
  it('ни одна карта не передаёт limit в payload.find', () => {
    const offenders: string[] = []
    for (const parts of SITEMAP_ROUTES) {
      const text = stripComments(read(...parts))
      if (/limit\s*:/.test(text)) {
        offenders.push(parts.join('/'))
      }
    }

    expect(
      offenders,
      'В карте стоит limit: в Payload явный limit побеждает pagination: false, ' +
        'поэтому записи сверх него молча выпадают из карты — без ошибок в логах.\n' +
        offenders.join('\n'),
    ).toEqual([])
  })

  it('все карты берут параметры выборки из общего слоя', () => {
    const offenders: string[] = []
    for (const parts of SITEMAP_ROUTES) {
      const text = read(...parts)
      if (!text.includes('sitemapFindArgs()')) {
        offenders.push(parts.join('/'))
      }
    }

    expect(offenders, 'Карта без общих параметров выборки:\n' + offenders.join('\n')).toEqual([])
  })
})

describe('#872 — тег карты один и тот же в маршруте и в хуке', () => {
  it('в хуках ревалидации теги карт берутся из общего модуля, а не пишутся руками', () => {
    const hooks = [
      ['collections', 'Posts', 'hooks', 'revalidatePost.ts'],
      ['collections', 'Pages', 'hooks', 'revalidatePage.ts'],
      ['collections', 'Projects', 'hooks', 'revalidateProject.ts'],
    ]

    const offenders: string[] = []
    for (const parts of hooks) {
      const text = read(...parts)
      if (!text.includes('SITEMAPS.')) {
        offenders.push(parts.join('/'))
      }
      if (/'[a-z]+-sitemap'/.test(text)) {
        offenders.push(`${parts.join('/')} — тег карты написан литералом`)
      }
    }

    expect(
      offenders,
      'Тег карты, написанный руками, может разъехаться с тегом в маршруте — ' +
        'и тогда карта замирает навсегда (так и случилось с картой проектов).\n' +
        offenders.join('\n'),
    ).toEqual([])
  })

  it('маршруты карт берут тег из общего модуля', () => {
    const offenders: string[] = []
    for (const parts of SITEMAP_ROUTES) {
      const text = read(...parts)
      if (!text.includes('SITEMAPS.')) {
        offenders.push(parts.join('/'))
      }
    }

    expect(offenders, 'Маршрут карты без общего тега:\n' + offenders.join('\n')).toEqual([])
  })
})

describe('#872 — корневая карта — индекс карт', () => {
  it('в сборочном конфиге включён генератор индекса карт', () => {
    const config = stripComments(readFileSync(path.join(WEB_ROOT, 'next-sitemap.config.cjs'), 'utf8'))

    expect(
      config,
      'Без generateIndexSitemap next-sitemap пишет urlset, а список exclude ' +
        '(\'/*\' — это «любой путь») исключает из него всё ⇒ urlset пустой ⇒ ' +
        'файл не пишется вовсе, и на проде остаётся закоммиченный сид с ' +
        'адресами localhost.',
    ).toContain('generateIndexSitemap: true')
  })

  it('объявленный набор карт в сборочном конфиге совпадает с общим списком', () => {
    const config = require(path.join(WEB_ROOT, 'next-sitemap.config.cjs'))

    const declared = config.robotsTxtOptions.additionalSitemaps as string[]
    const files = ['/pages-sitemap.xml', '/posts-sitemap.xml', '/projects-sitemap.xml']

    expect(declared.map((url) => url.replace(config.siteUrl, ''))).toEqual(files)
  })
})

describe('#872 — набор объявленных карт один', () => {
  it('llms.txt объявляет те же карты, что и robots.txt', () => {
    const llms = read('app', 'llms.txt', 'route.ts')
    const config = require(path.join(WEB_ROOT, 'next-sitemap.config.cjs'))

    expect(llms).toContain('SITEMAP_FILES')
    expect(llms).toContain('SITEMAP_INDEX_FILE')

    // Раньше список карт в llms.txt был написан руками и разошёлся с
    // robots.txt: карты проектов не было ни там, ни там — а объявлял robots.
    const declared = config.robotsTxtOptions.additionalSitemaps as string[]
    const files = declared.map((url) => url.replace(config.siteUrl, ''))

    expect(files).toContain('/projects-sitemap.xml')
  })

  it('в llms.txt нет ручного списка карт', () => {
    const llms = stripComments(read('app', 'llms.txt', 'route.ts'))

    expect(llms).not.toContain('/posts-sitemap.xml')
    expect(llms).not.toContain('/pages-sitemap.xml')
    expect(llms).not.toContain('/projects-sitemap.xml')
  })
})
