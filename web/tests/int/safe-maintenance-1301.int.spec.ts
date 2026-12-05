import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Промт КАРМАНА #1301 — «безопасное обслуживание». Контур **разбора URL-входа на
 * публичных маршрутах**: slug из параметра маршрута и номер страницы.
 *
 * **Класс дефекта — «правило разбора входа написано руками в копиях и разошлось
 * с платформой» + «приведение типа подменяет проверку значения».**
 *
 * 1. **Slug декодировался ДВАЖДЫ — платформа уже декодирует.** Next 16 отдаёт в
 *    `params` **уже декодированный** сегмент пути: маршрутизатор App Router
 *    декодирует его сам (`getRouteMatcher` → `decodeURIComponent`,
 *    `next/dist/shared/lib/router/utils/route-matcher.js`), а неразбираемую
 *    последовательность превращает в `DecodeError` (E528) → **400** ещё до
 *    страницы. То есть шесть наших маршрутов декодировали параметр **второй раз**
 *    (`decodeURIComponent(slug)`) — это «второй разбор уже разобранного»:
 *
 *      - slug с буквальным `%` (например `100%`): адрес `/posts/100%25` → Next
 *        декодирует в `100%` → наш `decodeURIComponent('100%')` бросает
 *        `URIError: URI malformed` → **500 на публичной странице**;
 *      - slug с буквальной последовательностью `%XX` (текст `a%20b`): адрес
 *        `/posts/a%2520b` → Next декодирует в `a%20b` → наш разбор даёт `a b` →
 *        **ищется другой slug**, то есть существующая страница выглядит как
 *        отсутствующая (тихая подмена адреса).
 *
 *    В соседних маршрутах того же проекта (`projects/[slug]/layout.tsx`, `feed`,
 *    `lavka`) slug из `params` используется **как есть** — и это работает, то
 *    есть в проекте жили **две копии одного правила**, и одна разбирала значение
 *    неправильно.
 *
 * 2. **Номер страницы разбирался приведением типа, а не проверкой.** На
 *    `/posts/page/[pageNumber]` стояло `Number(pageNumber)` +
 *    `Number.isInteger(...)` — а `Number.isInteger` отсекает только «не-целое»:
 *
 *      - `/posts/page/-1` → `Number('-1')` = -1, `isInteger(-1)` — истина →
 *        `payload.find({ page: -1 })` → Payload оставляет `-1`
 *        (`sanitizedPage = page || 1`, а `-1` — истина) → Drizzle:
 *        `offset = (page - 1) * limit = -24` → Postgres: **«OFFSET must not be
 *        negative»** → **500 на публичной странице**;
 *      - `/posts/page/99999999999999999999` → `Number(...)` = 1e20,
 *        `isInteger(1e20)` — истина → `offset = 1.2e21` → Postgres: **«bigint out
 *        of range»** → **500**;
 *      - `/projects/<slug>/posts?page=99999999999999999999` — та же копия
 *        правила (`Number.parseInt` + `page > 0`), тот же 500.
 *
 * **Приёмка — красный на откаченном фиксе:** откат каждой правки по отдельности
 * краснит **именно свой** тест.
 */

/* ─────────────────────────── вспомогательное ─────────────────────────── */

const SRC = join(__dirname, '..', '..', 'src')

/**
 * Только **код** файла — без комментариев.
 *
 * Нужно, чтобы утверждения вида «в коде больше нет `decodeURIComponent`»
 * проверяли именно код, а не прозу: в докстрингах объясняется, **что** было
 * сломано, — и это выглядело бы как нарушение.
 */
const codeOf = (relativePath: string): string => {
  const text = readFileSync(join(SRC, relativePath), 'utf8')
  let out = ''
  let i = 0
  let inLine = false
  let inBlock = false
  let quote: string | null = null
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inLine) {
      if (ch === '\n') {
        inLine = false
        out += ch
      }
      i += 1
      continue
    }
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false
        i += 2
        continue
      }
      i += 1
      continue
    }
    if (quote) {
      if (ch === '\\') {
        out += ch
        out += next ?? ''
        i += 2
        continue
      }
      if (ch === quote) quote = null
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      inLine = true
      i += 2
      continue
    }
    if (ch === '/' && next === '*') {
      inBlock = true
      i += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** Все файлы каталога (рекурсивно) — чтобы проверить «копий правила не осталось». */
const filesUnder = (dir: string): string[] => {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...filesUnder(full))
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full)
  }
  return out
}

/** Матчер Next — ровно тот, которым сервер разбирает сегмент пути. */
const nextRequire = createRequire(import.meta.url)
const { getRouteMatcher } = nextRequire('next/dist/shared/lib/router/utils/route-matcher')
const { getRouteRegex } = nextRequire('next/dist/shared/lib/router/utils/route-regex')

/* ─────────────────── 1. платформенный контракт (доказательство) ─────────────────── */

describe('#1301 — контракт платформы: сегмент пути приходит УЖЕ декодированным', () => {
  const matchPosts = getRouteMatcher(getRouteRegex('/posts/[slug]'))

  it('не-ASCII slug декодирует Next (то есть декодировать его ещё раз не надо)', () => {
    expect(matchPosts('/posts/%D0%BD%D0%BE%D0%B2%D0%BE%D1%81%D1%82%D0%B8')).toEqual({
      slug: 'новости',
    })
  })

  it('буквальный % доезжает до маршрута как буквальный %', () => {
    // Именно это значение раньше роняло страницу: наш второй `decodeURIComponent`
    // получал `100%` и бросал `URIError: URI malformed`.
    expect(matchPosts('/posts/100%25')).toEqual({ slug: '100%' })
  })

  it('буквальная последовательность %XX доезжает как есть (а не как «пробел»)', () => {
    expect(matchPosts('/posts/a%2520b')).toEqual({ slug: 'a%20b' })
  })

  it('неразбираемая последовательность Next отвергает САМ (400), до страницы', () => {
    expect(() => matchPosts('/posts/%')).toThrow()
  })
})

/* ─────────────────── 2. общее правило разбора slug ─────────────────── */

describe('#1301 — slug из параметра маршрута берётся как есть', () => {
  it('правило одно: значение не меняется', async () => {
    const { readSlugParam } = await import('@/utilities/slugParam')

    expect(readSlugParam('novosti')).toBe('novosti')
    expect(readSlugParam('новости')).toBe('новости')
    expect(readSlugParam('100%')).toBe('100%')
    expect(readSlugParam('a%20b')).toBe('a%20b')
  })

  it('правило никогда не бросает (старый второй разбор — бросал)', async () => {
    const { readSlugParam } = await import('@/utilities/slugParam')

    // Старое поведение: `decodeURIComponent` на уже декодированном значении.
    expect(() => decodeURIComponent('100%')).toThrow()
    // Новое: значение берётся как есть — край не превращается в 500.
    expect(() => readSlugParam('100%')).not.toThrow()
  })

  it('отсутствующий параметр → запасное значение (как деструктуризация)', async () => {
    const { readSlugParam } = await import('@/utilities/slugParam')

    expect(readSlugParam(undefined)).toBe('')
    expect(readSlugParam(undefined, 'home')).toBe('home')
    expect(readSlugParam('')).toBe('')
  })
})

/* ─────────────────── 3. копий правила в маршрутах не осталось ─────────────────── */

describe('#1301 — маршруты берут slug по общему правилу', () => {
  const SLUG_ROUTES = [
    'app/(frontend)/[slug]/page.tsx',
    'app/(frontend)/posts/[slug]/page.tsx',
    'app/(frontend)/events/[slug]/page.tsx',
    'app/(frontend)/services/[slug]/page.tsx',
    'app/(frontend)/shop/[slug]/page.tsx',
    'app/(frontend)/projects/[slug]/page.tsx',
  ] as const

  it('ни один маршрут не декодирует slug второй раз', () => {
    for (const route of SLUG_ROUTES) {
      const code = codeOf(route)
      expect(code, route).not.toMatch(/decodeURIComponent/)
      expect(code, route).toMatch(/readSlugParam\(/)
    }
  })

  it('во всём публичном фронте не осталось `decodeURIComponent`', () => {
    // Правило «slug из параметра маршрута — уже декодирован» живёт в одном
    // файле (`utilities/slugParam.ts`); копий быть не должно.
    const offenders = filesUnder(join(SRC, 'app', '(frontend)'))
      .filter((file) => codeOf(file.replace(SRC, '').replace(/^[\\/]/, '')).includes('decodeURIComponent'))
      .map((file) => file.replace(SRC, '').replace(/^[\\/]/, ''))
    expect(offenders).toEqual([])
  })

  it('соседние маршруты проекта не декодируют slug (они и так берут его как есть)', () => {
    // Соседи — контрпример к «двойному разбору»: они берут slug из `params` как
    // есть, и это работает. Значит «как есть» — правильное значение, а не
    // «недоделанный» разбор.
    for (const route of [
      'app/(frontend)/projects/[slug]/layout.tsx',
      'app/(frontend)/projects/[slug]/feed/page.tsx',
      'app/(frontend)/projects/[slug]/lavka/page.tsx',
    ]) {
      expect(codeOf(route), route).not.toMatch(/decodeURIComponent/)
    }
  })
})

/* ─────────────────── 4. номер страницы: общее правило числа ─────────────────── */

describe('#1301 — номер страницы разбирается общим правилом', () => {
  it('мусорный номер страницы отсекается на входе', async () => {
    const { readPositiveInt } = await import('@/utilities/numbers')

    expect(readPositiveInt('-1')).toBeNull() // был 500: отрицательный OFFSET
    expect(readPositiveInt('0')).toBeNull()
    expect(readPositiveInt('1.5')).toBeNull()
    expect(readPositiveInt('abc')).toBeNull()
    expect(readPositiveInt('')).toBeNull()
    // 1e20 — целое число, но не «безопасное»: OFFSET ушёл бы за пределы bigint.
    expect(readPositiveInt('99999999999999999999')).toBeNull()
  })

  it('валидный номер страницы принимается (счастливый путь прежний)', async () => {
    const { readPositiveInt } = await import('@/utilities/numbers')

    expect(readPositiveInt('1')).toBe(1)
    expect(readPositiveInt('12')).toBe(12)
  })

  it('маршрут пагинации берёт общее правило, а не `Number(...)`', () => {
    const route = codeOf('app/(frontend)/posts/page/[pageNumber]/page.tsx')
    expect(route).toMatch(/readPositiveInt\(pageNumber\)/)
    expect(route).not.toMatch(/Number\(pageNumber\)/)
    expect(route).not.toMatch(/Number\.isInteger\(sanitizedPageNumber\)/)
  })

  it('второй маршрут пагинации тоже — копии правила не осталось', () => {
    const route = codeOf('app/(frontend)/projects/[slug]/posts/page.tsx')
    expect(route).toMatch(/readPositiveInt\(pageParam\)/)
    expect(route).not.toMatch(/Number\.parseInt\(pageParam/)
    expect(route).not.toMatch(/Number\.isInteger\(page\)/)
  })
})

/* ─────────────────── 5. поведение маршрута пагинации (без БД) ─────────────────── */

const h = vi.hoisted(() => {
  const findCalls: Array<{ page?: number }> = []
  return {
    findCalls,
    payload: {
      find: async (args: { page?: number }) => {
        findCalls.push(args)
        return { docs: [], page: args.page ?? 1, totalDocs: 0, totalPages: 0 }
      },
    },
  }
})

// БД не нужна: маршрут обязан отвергнуть мусорный номер страницы **до** запроса.
// `@payload-config` и `payload` замоканы, чтобы тест не поднимал ни базу, ни
// Payload; `next/navigation` — чтобы `notFound()` бросал служебное исключение
// (в Next он прерывает рендер).
vi.mock('@payload-config', () => ({ default: {} }))
vi.mock('payload', () => ({ getPayload: async () => h.payload }))
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_HTTP_ERROR_FALLBACK;404')
  },
  redirect: () => {
    throw new Error('NEXT_REDIRECT')
  },
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {}, refresh: () => {} }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))

describe('#1301 — мусорный номер страницы: 404, а не 500', () => {
  beforeEach(() => {
    h.findCalls.length = 0
  })

  const renderPage = async (pageNumber: string) => {
    const { default: PostsPage } = await import('@/app/(frontend)/posts/page/[pageNumber]/page')
    return PostsPage({ params: Promise.resolve({ pageNumber }) } as never)
  }

  it('-1 → 404 (а не 500 «OFFSET must not be negative»)', async () => {
    await expect(renderPage('-1')).rejects.toThrow('404')
  })

  it('огромное число → 404 (а не 500 «bigint out of range»)', async () => {
    await expect(renderPage('99999999999999999999')).rejects.toThrow('404')
  })

  it('мусорный номер не доходит до базы вовсе', async () => {
    await expect(renderPage('-1')).rejects.toThrow('404')
    expect(h.findCalls.length).toBe(0)
  })

  it('валидный номер идёт в базу именно таким (счастливый путь прежний)', async () => {
    await renderPage('3')
    expect(h.findCalls[0]?.page).toBe(3)
  })
})
