import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { codeOf, relative, srcFiles } from './helpers/sourceTree'
import type { GalleryEntry } from '@/app/(frontend)/projects/[slug]/gallery/entries'

/**
 * Промт КАРМАНА #0 — «безопасное обслуживание». Контур: **горячие пути**.
 *
 * Три правки, каждая — **одно и то же правило, поднятое в одно место**:
 *
 *   1. **Чтение документа коллекции по slug.** React `cache()` кладёт
 *      **объектные** аргументы в `WeakMap` (по идентичности), а **примитивы** —
 *      в `Map` (по значению). Слово «cache» тут означает «мемоизация», а «WeakMap»
 *      — «по указателю». То есть мемоизация работает **только** на примитивах.
 *      Слово «объект» в этом предложении — про **аргумент**, а не про
 *      возвращаемое значение: возвращать можно что угодно.
 *      Ключ был объектом-литералом `{ slug }` — на каждый вызов новый, то есть
 *      **промах кэша на каждом вызове**. На странице проекта документ читают
 *      трижды (layout, `generateMetadata`, тело страницы), и все три запроса
 *      были одинаковыми.
 *   2. **Печать даты.** `toLocaleString(locale, options)` **внутри себя**
 *      создаёт новый `Intl.DateTimeFormat` **на каждый вызов** — ICU-форматтер
 *      стоит ≈ 61 мкс, кэшированный ≈ 1,4 мкс.
 *   3. **Дедупликация галереи.** Шла **в квадрате**: для каждого элемента `filter`
 *      искал его первое вхождение `findIndex` по всему списку.
 *
 * **Приёмка — красный на откате.** Возврат любой из трёх правок краснит
 * **именно свой** тест: объектный ключ — тест на мемоизацию и на исходниках,
 * `toLocaleString` с опциями — тест на количество конструкторов форматтера,
 * `findIndex` — тест на совпадение выхода дедупликации.
 */

/* ───────────────────── 1. мок React `cache()` по его же правилу ───────────────────── */

/**
 * Все исходники проекта — список считается **один раз на процесс**, на
 * импорте модуля: обход дерева на Windows дорог (`statSync` — узкое место), и
 * считать его внутри теста — значит тратить **бюджет таймаута** на файловую
 * систему. Тот же приём, что в `safe-maintenance-0.int.spec.ts`.
 */
const ALL_SRC_FILES = srcFiles()

/**
 * React `cache()` — **по его собственному правилу**, а не «как нам удобно».
 *
 * Клиентская сборка `react`, которую грузит vitest, содержит **заглушку**
 * `cache` (`react/cjs/react.development.js`: `exports.cache = function () {
 * return function () { return fn.apply(null, arguments) } }`) — то есть вне
 * RSC-рендера она **не мемоизирует ничего**. Поэтому здесь ставится мок,
 * **воспроизводящий правило RSC-сборки** — а оно проверяется отдельно, по
 * исходнику установленного React (см. тест «правило React не изменилось»).
 *
 * Правило (React 19.2.1, `react/cjs/react.react-server.development.js`, тело
 * `exports.cache`): объектный или функциональный аргумент → `WeakMap`
 * (**по идентичности**), примитивный → `Map` (**по значению**).
 */
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()

  type CacheNode = {
    objects: WeakMap<object, CacheNode>
    primitives: Map<unknown, CacheNode>
    state: 0 | 1 | 2
    value: unknown
  }

  const newNode = (): CacheNode => ({
    objects: new WeakMap<object, CacheNode>(),
    primitives: new Map<unknown, CacheNode>(),
    state: 0,
    value: undefined,
  })

  const cache = <T extends (...args: never[]) => unknown>(fn: T): T => {
    const root = new Map<unknown, CacheNode>()
    return function (this: unknown, ...args: never[]) {
      let node = root.get(fn)
      if (!node) {
        node = newNode()
        root.set(fn, node)
      }
      for (const arg of args) {
        if (typeof arg === 'function' || (typeof arg === 'object' && arg !== null)) {
          let next = node.objects.get(arg as object)
          if (!next) {
            next = newNode()
            node.objects.set(arg as object, next)
          }
          node = next
        } else {
          let next = node.primitives.get(arg)
          if (!next) {
            next = newNode()
            node.primitives.set(arg, next)
          }
          node = next
        }
      }
      if (node.state === 1) return node.value
      if (node.state === 2) throw node.value
      try {
        const result = fn(...args)
        node.state = 1
        node.value = result
        return result
      } catch (error) {
        node.state = 2
        node.value = error
        throw error
      }
    } as unknown as T
  }

  return { ...actual, cache }
})

/* ───────────────────── мок БД: правило проверяется без базы ───────────────────── */

const h = vi.hoisted(() => ({
  findCalls: [] as Array<Record<string, unknown>>,
  docs: [] as unknown[],
  draftEnabled: false,
}))

vi.mock('@payload-config', () => ({ default: {} }))
vi.mock('payload', () => ({
  getPayload: async () => ({
    find: async (args: Record<string, unknown>) => {
      h.findCalls.push(args)
      return { docs: h.docs }
    },
  }),
}))
vi.mock('next/headers', () => ({
  draftMode: async () => ({ isEnabled: h.draftEnabled }),
}))

/* ───────────────────── 1. мемоизация: ключ — примитив ───────────────────── */

describe('#0 — чтение документа по slug мемоизируется (один запрос, а не три)', () => {
  it('один и тот же slug — ровно один запрос в базу', async () => {
    const { makeDocBySlugQuery } = await import('@/app/(frontend)/queries/collectionDoc')

    h.docs = [{ id: 1, title: 'Гоньба' }]
    h.findCalls.length = 0

    const query = makeDocBySlugQuery({ collection: 'projects', drafts: true })
    // Три чтения одного и того же документа — как на странице проекта:
    // layout, `generateMetadata` и тело страницы.
    const [a, b, c] = await Promise.all([query('eco-hotel'), query('eco-hotel'), query('eco-hotel')])

    expect(a).toEqual({ id: 1, title: 'Гоньба' })
    expect(b).toEqual(a)
    expect(c).toEqual(a)
    expect(h.findCalls.length).toBe(1)
  })

  it('разные slug — разные запросы (мемоизация не склеивает документы)', async () => {
    const { makeDocBySlugQuery } = await import('@/app/(frontend)/queries/collectionDoc')

    h.docs = [{ id: 1 }]
    h.findCalls.length = 0

    const query = makeDocBySlugQuery({ collection: 'projects', drafts: true })
    await query('eco-hotel')
    await query('vyatskiy-sbor')

    expect(h.findCalls.length).toBe(2)
    expect(h.findCalls.map((call) => (call.where as { slug: { equals: string } }).slug.equals)).toEqual([
      'eco-hotel',
      'vyatskiy-sbor',
    ])
  })

  it('объектный ключ мемоизацию ломает — вот почему ключ обязан быть примитивом', async () => {
    const { cache } = await import('react')

    let objectCalls = 0
    const byObject = cache(async (arg: { slug: string }) => {
      objectCalls += 1
      return arg.slug
    })
    await byObject({ slug: 'a' })
    await byObject({ slug: 'a' })
    // Объект — по идентичности: два литерала — два ключа — два вызова.
    expect(objectCalls).toBe(2)

    let primitiveCalls = 0
    const byPrimitive = cache(async (slug: string) => {
      primitiveCalls += 1
      return slug
    })
    await byPrimitive('a')
    await byPrimitive('a')
    // Примитив — по значению: один ключ — один вызов.
    expect(primitiveCalls).toBe(1)
  })

  it('правило React не изменилось: объекты — по идентичности, примитивы — по значению', () => {
    // Мок выше воспроизводит правило RSC-сборки React. Если React поменяет
    // правило, мок **перестанет соответствовать** — и гарт обязан это заметить,
    // а не молча проверять несуществующее поведение. Поэтому здесь читается
    // **исходник установленного React** и проверяется, что правило на месте.
    const cjsDir = join(__dirname, '..', '..', 'node_modules', 'react', 'cjs')
    const candidates = readdirSync(cjsDir).filter(
      (name) => name.startsWith('react.react-server') && name.endsWith('.js'),
    )
    expect(candidates.length).toBeGreaterThan(0)

    const source = candidates
      .map((name) => readFileSync(join(cjsDir, name), 'utf8'))
      .find((text) => text.includes('exports.cache'))
    expect(source).toBeDefined()

    const cacheBody = source!.slice(source!.indexOf('exports.cache'))
    // Объектный аргумент → WeakMap (по идентичности).
    expect(cacheBody).toMatch(/new WeakMap\(\)/)
    // Примитивный аргумент → Map (по значению).
    expect(cacheBody).toMatch(/new Map\(\)/)
    // Ветка выбирается по типу аргумента.
    expect(cacheBody).toMatch(/"object" === typeof arg/)
  })

  it('вызовы страницы передают slug строкой, а не объектом', () => {
    // **Маркер — по коду, а не по имени.** Возврат объектного аргумента хоть в
    // одном месте снова выключит мемоизацию — тихо, без ошибок, и страница
    // снова уедет в БД трижды за рендер.
    const offenders = ALL_SRC_FILES.filter((file) => /\bquery[A-Za-z]*BySlug\s*\(\s*\{/.test(codeOf(file)))
      .map(relative)
      .sort()

    expect(offenders).toEqual([])
  })
})

/* ───────────────────── 2. печать даты: форматтер один на набор опций ───────────────────── */

describe('#0 — печать даты не создаёт ICU-форматтер на каждый вызов', () => {
  it('конструкторов форматтера — по одному на набор опций, а не по одному на вызов', async () => {
    const real = Intl.DateTimeFormat
    let constructed = 0

    const counting = new Proxy(real, {
      construct(target, args, newTarget) {
        constructed += 1
        return Reflect.construct(target, args, newTarget)
      },
    })

    Object.defineProperty(Intl, 'DateTimeFormat', {
      value: counting,
      configurable: true,
      writable: true,
    })

    try {
      const { formatChatDateTime, formatDateParts, formatDateTime, formatLongDate, formatPostDate, formatShortDateTime } =
        await import('@/utilities/formatDate')

      const date = new Date(2026, 11, 9, 18, 47, 33)
      const printAll = () => {
        formatDateParts(date)
        formatPostDate(date)
        formatPostDate(date, true)
        formatChatDateTime(date)
        formatLongDate(date)
        formatShortDateTime(date)
        formatDateTime(date)
      }

      printAll()
      const afterWarmup = constructed
      // Каждый набор опций — свой форматтер: 4 (части даты) + 1 (пост) +
      // 1 (пост со временем) + 1 (чат) + 1 (длинная) + 1 (короткая) + 1 (по
      // умолчанию) = 10.
      expect(afterWarmup).toBe(10)

      for (let i = 0; i < 1000; i += 1) printAll()
      // 7000 вызовов — и ни одного нового форматтера.
      expect(constructed).toBe(afterWarmup)
    } finally {
      Object.defineProperty(Intl, 'DateTimeFormat', {
        value: real,
        configurable: true,
        writable: true,
      })
    }
  })
})

/* ───────────────────── 3. дедупликация галереи: вывод тот же ───────────────────── */

/** Прежнее правило дедупликации — **в квадрате** (`filter` + `findIndex`). */
const oldDedupe = <T>(entries: readonly T[], keyOf: (value: T, index: number) => string): T[] =>
  entries.filter((entry, index, all) => {
    const key = keyOf(entry, index)
    return all.findIndex((candidate, candidateIndex) => keyOf(candidate, candidateIndex) === key) === index
  })

/** Детерминированный генератор — списки должны быть воспроизводимы. */
const makeRandom = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}

describe('#0 — дедупликация галереи даёт тот же список, что и прежнее правило', () => {
  it('на 200 случайных списках вывод совпадает побайтово', async () => {
    const { dedupeGalleryEntries, getMediaKey } = await import(
      '@/app/(frontend)/projects/[slug]/gallery/entries'
    )

    for (let seed = 1; seed <= 200; seed += 1) {
      const random = makeRandom(seed)
      const size = Math.floor(random() * 240)

      const entries = Array.from({ length: size }, () => {
        const kind = random()
        if (kind < 0.2) return null
        if (kind < 0.4) return Math.floor(random() * 50)
        if (kind < 0.6) return { id: Math.floor(random() * 40), filename: `f${Math.floor(random() * 30)}.jpg` }
        if (kind < 0.8) return { yandexPath: `/disk/${Math.floor(random() * 30)}` }
        return { url: `/media/${Math.floor(random() * 30)}.jpg` }
      }) as unknown as GalleryEntry[]

      const before = oldDedupe(entries, getMediaKey)
      const after = dedupeGalleryEntries(entries)

      expect(after, `seed ${seed}`).toEqual(before)
      expect(after.length, `seed ${seed}`).toBe(before.length)
    }
  })

  it('элементы без признаков не склеиваются: запасной ключ учитывает позицию', async () => {
    const { dedupeGalleryEntries } = await import('@/app/(frontend)/projects/[slug]/gallery/entries')

    // Два «безымянных» элемента — разные позиции, разные запасные ключи.
    const entries = [{}, {}, {}]
    expect(dedupeGalleryEntries(entries)).toHaveLength(3)
  })

  it('одинаковые медиа остаются в списке один раз, первое вхождение', async () => {
    const { dedupeGalleryEntries } = await import('@/app/(frontend)/projects/[slug]/gallery/entries')

    const first = { id: 7, filename: 'a.jpg' } as unknown as GalleryEntry
    const second = { id: 7, filename: 'a.jpg' } as unknown as GalleryEntry
    const other = { id: 8, filename: 'b.jpg' } as unknown as GalleryEntry

    const result = dedupeGalleryEntries([first, second, other])
    expect(result).toHaveLength(2)
    expect(result[0]).toBe(first)
    expect(result[1]).toBe(other)
  })

  it('дедупликация не обходит список целиком для каждого элемента', () => {
    // **Маркер — по коду.** Прежнее правило для каждого элемента искало его
    // первое вхождение `findIndex` по **всей** коллекции — то есть проходило
    // список целиком для каждого элемента (в квадрате). Правило должно
    // проходить список **один раз**; множество `seen` помнит уже виденные ключи.
    const code = codeOf(
      join(__dirname, '..', '..', 'src', 'app', '(frontend)', 'projects', '[slug]', 'gallery', 'entries.ts'),
    )
    expect(code).not.toMatch(/findIndex/)
  })
})
