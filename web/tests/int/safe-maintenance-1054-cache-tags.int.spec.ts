import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative as relativePath } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Промт КАРМАНА #1054 — «безопасное обслуживание». Теги кэша глобалов и константы
 * темы — **в одном месте**.
 *
 * **Что было сломано (класс «тег/константа, написанная руками в двух местах»).**
 * Ровно этот класс стоил двух уже починенных дефектов:
 *
 *   - замороженной карты сайта (#872): тег карты был в маршруте карты, а хук
 *     коллекции его не сбрасывал — карта перестала меняться совсем;
 *   - сломанного редиректа (#907): список редиректов кэшировал снимок цели, а
 *     сбрасывался не всегда.
 *
 * Здесь был тот же класс, но в другом месте:
 *
 *   1. **Тег кэша глобала** (`global_header` / `global_footer`) был написан руками
 *      в **трёх** местах: производитель записи (`utilities/getGlobals.ts`) и два
 *      сбрасывателя (`Header/hooks/revalidateHeader.ts`,
 *      `Footer/hooks/revalidateFooter.ts`). Модуль `utilities/cacheTags.ts`, который
 *      существует **именно** для этого («теги кэша — одно место на проект»), держал
 *      только тег документа. Ничто не мешало производителю и сбрасывателю
 *      разъехаться: запись в кэше шапки или подвала живёт до инвалидации по тегу
 *      (в Next 16 — до года), то есть в таком случае **навсегда**.
 *   2. **Константы темы** (`themeLocalStorageKey`, `defaultTheme`) были объявлены
 *      дважды: в `providers/Theme/shared.ts` и в `providers/Theme/ThemeSelector/types.ts`
 *      (остатке стартового шаблона Payload, из которого в проекте жил только этот
 *      файл). `InitTheme` (скрипт до отрисовки) читал ключ **из того**, а
 *      `ThemeProvider` — **из другого**. Значения сегодня совпадают, но источник
 *      чтения был разным — то есть разъехаться им ничего не мешало.
 *
 * Тест проверяет **свойство**, а не «файл существует»: производитель и сбрасыватель
 * обязаны класть и сбрасывать **один и тот же** тег, а константа — быть объявлена
 * ровно в одном месте.
 */

const mocks = vi.hoisted(() => ({
  path: vi.fn(),
  tag: vi.fn(),
  log: vi.fn(),
  cache: [] as { keyParts: string[]; tags: string[] }[],
}))

vi.mock('@/utilities/safeRevalidate', () => ({
  safeRevalidatePath: mocks.path,
  safeRevalidateTag: mocks.tag,
}))

// `getGlobals.ts` тянет `@payload-config` и `payload` — они тут не нужны: тест
// проверяет, КАКОЙ тег кладёт производитель, а не что он грузит из БД.
vi.mock('@payload-config', () => ({ default: {} }))
vi.mock('payload', () => ({ getPayload: vi.fn() }))

vi.mock('next/cache', () => ({
  unstable_cache: (
    fn: unknown,
    keyParts: string[],
    opts: { tags: string[] },
  ) => {
    mocks.cache.push({ keyParts, tags: opts.tags })
    return fn
  },
}))

import { revalidateFooter } from '@/Footer/hooks/revalidateFooter'
import { revalidateHeader } from '@/Header/hooks/revalidateHeader'
import { globalCacheTag } from '@/utilities/cacheTags'
import { getCachedGlobal } from '@/utilities/getGlobals'

const SRC = join(__dirname, '..', '..', 'src')

const walk = (dir: string): string[] => {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) found.push(...walk(full))
    else if (/\.(ts|tsx)$/.test(entry)) found.push(full)
  }
  return found
}

const read = (file: string) => readFileSync(file, 'utf8')

// Путь приводим к виду «a/b/c» — тест идёт и на Windows-машине, и на CI (ubuntu),
// где разделитель другой.
const relative = (file: string) => relativePath(SRC, file).split(/[\\/]/).join('/')

const callHook = (hook: unknown, args: Record<string, unknown>) =>
  (hook as (a: never) => unknown)(args as never)

beforeEach(() => {
  mocks.path.mockClear()
  mocks.tag.mockClear()
  mocks.log.mockClear()
  mocks.cache.length = 0
})

describe('#1054 — тег кэша глобала: производитель и сбрасыватель — один и тот же', () => {
  it('сбрасыватель шапки кладёт тег из общего модуля', () => {
    callHook(revalidateHeader, {
      doc: { id: 'header' },
      req: { payload: { logger: { info: mocks.log } }, context: {} },
    })

    expect(mocks.tag).toHaveBeenCalledWith(globalCacheTag('header'))
  })

  it('сбрасыватель подвала кладёт тег из общего модуля', () => {
    callHook(revalidateFooter, {
      doc: { id: 'footer' },
      req: { payload: { logger: { info: mocks.log } }, context: {} },
    })

    expect(mocks.tag).toHaveBeenCalledWith(globalCacheTag('footer'))
  })

  it('производитель записи кладёт РОВНО ТОТ ЖЕ тег, что и сбрасыватель', () => {
    getCachedGlobal('header', 1)

    const produced = mocks.cache.at(-1)?.tags
    expect(produced).toEqual([globalCacheTag('header')])
  })

  it('форма тега не изменилась — поведение прежнее', () => {
    // Строка тега публичная: по ней сбрасывается кэш, и она же могла попасть
    // в логи/снапшоты. Правка обязана её сохранить.
    expect(globalCacheTag('header')).toBe('global_header')
    expect(globalCacheTag('footer')).toBe('global_footer')
  })

  it('глубина по-прежнему входит в ключ кэша (иначе шапка и подвал делят запись)', () => {
    getCachedGlobal('header', 0)
    getCachedGlobal('header', 1)

    expect(mocks.cache.map((c) => c.keyParts)).toEqual([
      ['global', 'header', '0'],
      ['global', 'header', '1'],
    ])
  })
})

describe('#1054 — константа объявлена ровно в одном месте', () => {
  const files = walk(SRC)

  it('обход исходников что-то нашёл — иначе проверки ниже декоративны', () => {
    expect(files.length).toBeGreaterThan(50)
  })

  it('тег глобала `global_...` собирается только в cacheTags.ts', () => {
    const offenders = files
      .filter((file) => read(file).includes('global_${'))
      .map(relative)
      .filter((file) => file !== 'utilities/cacheTags.ts')

    expect(offenders).toEqual([])
  })

  it('ключ localStorage темы объявлен ровно в одном файле', () => {
    const offenders = files.filter((file) => /themeLocalStorageKey\s*=/.test(read(file))).map(relative)

    expect(offenders).toEqual(['providers/Theme/shared.ts'])
  })

  it('тема по умолчанию объявлена ровно в одном файле', () => {
    const offenders = files.filter((file) => /defaultTheme\s*=/.test(read(file))).map(relative)

    expect(offenders).toEqual(['providers/Theme/shared.ts'])
  })

  it('тип темы объявлен ровно в одном файле', () => {
    const offenders = files
      .filter((file) => /export type Theme\b/.test(read(file)))
      .map(relative)

    expect(offenders).toEqual(['providers/Theme/types.ts'])
  })

  it('остаток стартового шаблона Payload (ThemeSelector/types.ts) удалён', () => {
    expect(files.some((file) => relative(file).includes('ThemeSelector'))).toBe(false)
  })
})

describe('#1054 — тема шапки: правило одно, тема — свойство страницы', () => {
  const files = walk(SRC)

  it('правило «поставить тему шапки» не размазано по копиям', () => {
    // Раньше пять маршрутов держали у себя байт-в-байт одинаковый
    // `page.client.tsx`. Копии уже разошлись (у поста тема тёмная), а правка
    // логики в одной не доезжала до остальных.
    //
    // Перечислены ровно три места, и это полный список:
    //   - провайдер (он и держит состояние);
    //   - общий компонент (единственная реализация правила);
    //   - HighImpact-герой (см. следующий тест — там зафиксировано
    //     противоречие, которое решает владелец, а не обслуживание).
    const users = files
      .filter((file) => /useHeaderTheme/.test(read(file)))
      .map(relative)
      .sort()

    expect(users).toEqual([
      'heros/HighImpact/index.tsx',
      'providers/HeaderTheme/HeaderThemeSetter.tsx',
      'providers/HeaderTheme/index.tsx',
    ])
  })

  it('HighImpact-герой задаёт тему сам — противоречие зафиксировано, не «поправлено»', () => {
    // Герой просит «dark» при **каждом** рендере, а маршрут — «light» при
    // монтировании. На первом рендере побеждает маршрут (эффекты детей идут
    // раньше родительских), но любой следующий рендер героя уводит шапку в
    // «dark». Какая из двух задач правильная — решение владельца; здесь
    // зафиксировано, что второй «писатель» темы ровно один и он известен.
    const hero = read(join(SRC, 'heros/HighImpact/index.tsx'))
    expect(hero).toContain("setHeaderTheme('dark')")
  })

  it('правило шапки живёт в одном файле', () => {
    const setters = files
      .filter((file) => /HeaderThemeSetter/.test(read(file)))
      .map(relative)
      .filter((file) => !file.startsWith('app/(frontend)/'))

    expect(setters).toEqual(['providers/HeaderTheme/HeaderThemeSetter.tsx'])
  })

  it('каждая страница задаёт свою тему шапки явно', () => {
    // Тема — свойство страницы, и видно это в её `page.tsx`: у поста тёмная
    // (тёмный герой под шапкой), у остальных — светлая. Регрессия «тема
    // поменялась молча в одной копии» здесь ловится.
    const expected: Record<string, string> = {
      'app/(frontend)/[slug]/page.tsx': 'light',
      'app/(frontend)/posts/page.tsx': 'light',
      'app/(frontend)/posts/[slug]/page.tsx': 'dark',
      'app/(frontend)/posts/page/[pageNumber]/page.tsx': 'light',
      'app/(frontend)/search/page.tsx': 'light',
    }

    for (const [path, theme] of Object.entries(expected)) {
      const source = read(join(SRC, path))
      expect(source, path).toContain(`<HeaderThemeSetter theme="${theme}" />`)
    }
  })
})
