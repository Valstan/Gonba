import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * Промт КАРМАНА #926 — «безопасное обслуживание». Сторожевые гварды контура
 * «проверка использования файла на Яндекс.Диске».
 *
 * Файл **не импортирует** ничего нового из приложения — он смотрит в
 * исходники. Поэтому на старом коде он падает не «модуль не найден», а **по
 * утверждению**: видно, где именно правило разъехалось или где ошибка
 * глотается.
 *
 * Что он охраняет:
 *   1. маршрут `/yadisk-api/usage` **не глотает ошибки** — сбой хранилища не
 *      должен выглядеть как «файла нигде нет»;
 *   2. выборка в поиске использования идёт **по страницам** — ни одна выборка
 *      не обрезается молча;
 *   3. клиент **не превращает упавшую проверку в пустой список** и не рисует
 *      «Не используется» файлу, который не проверялся;
 *   4. **оба** разрушающих пути (перенос в корзину и удаление из контекстного
 *      меню) спрашивают про использование — правило живёт в одном месте.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = path.resolve(HERE, '../..')
const SRC = path.join(WEB_ROOT, 'src')

const read = (...parts: string[]): string => readFileSync(path.join(SRC, ...parts), 'utf8')

/**
 * Убирает комментарии, чтобы гвард смотрел на **код**, а не на текст.
 *
 * Без этого гвард ловил бы сам себя: в докстрингах объясняется, какие правила
 * были до правки, — и это выглядело бы как нарушение. Комментарий — не правило;
 * правило — то, что исполняется.
 */
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1')

const ROUTE = ['app', 'yadisk-api', 'usage', 'route.ts']
const LOOKUP = ['server', 'media-usage', 'usageLookup.ts']
const MANAGER = ['components', 'YandexDiskManager', 'index.tsx']

describe('#926 — маршрут проверки использования не глотает ошибки', () => {
  it('маршрут существует', () => {
    expect(existsSync(path.join(SRC, ...ROUTE))).toBe(true)
  })

  it('в маршруте нет пустого catch — ошибка не превращается в «пусто»', () => {
    const text = stripComments(read(...ROUTE))

    // `catch {}` и `catch (e) {}` без тела — «ошибка съедена».
    const emptyCatches = text.match(/catch\s*(\([^)]*\))?\s*\{\s*\}/g) ?? []
    expect(
      emptyCatches,
      'Маршрут глотает ошибку пустым catch: сбой хранилища уйдёт как «использований нет».\n' +
        emptyCatches.join('\n'),
    ).toEqual([])
  })

  it('сбой хранилища заканчивается 500, а не 200 с пустым списком', () => {
    const text = stripComments(read(...ROUTE))

    expect(text).toContain('status: 500')
    expect(text).toContain('catch')
  })

  it('поиск вынесен в отдельный модуль — правило живёт в одном месте', () => {
    expect(
      existsSync(path.join(SRC, ...LOOKUP)),
      'Нет общего модуля поиска использования: правило размазано по маршруту, и его ' +
        'нечем проверить тестом.',
    ).toBe(true)
  })
})

describe('#926 — выборка не обрезается молча', () => {
  it('каждая выборка в модуле поиска обходится по страницам', () => {
    const text = stripComments(read(...LOOKUP))
    const finds = [...text.matchAll(/payload\.find\(/g)]

    expect(finds.length, 'В модуле поиска не осталось ни одной выборки.').toBeGreaterThan(0)

    const notPaged: string[] = []
    for (const match of finds) {
      const before = text.slice(Math.max(0, match.index - 160), match.index)
      if (!before.includes('collectAllPages(')) {
        notPaged.push(before.slice(-80).trim())
      }
    }

    expect(
      notPaged,
      'Выборка без постраничного обхода: хвост списка молча выпадает из ответа.\n' +
        notPaged.join('\n---\n'),
    ).toEqual([])
  })

  it('в модуле поиска нет `pagination: false` рядом с limit (это тихая потеря)', () => {
    const text = stripComments(read(...LOOKUP))
    expect(text).not.toContain('pagination: false')
  })

  it('в модуле поиска есть обход страниц', () => {
    const text = stripComments(read(...LOOKUP))
    expect(text).toContain('collectAllPages')
  })
})

describe('#926 — клиент не выдаёт сбой и непроверенность за «не используется»', () => {
  it('упавшая проверка не превращается в пустой список', () => {
    const text = stripComments(read(...MANAGER))

    expect(
      text.includes('return [itemPath, []]'),
      'Упавшая проверка отдаёт пустой список — сбой хранилища выглядит как «файла нигде нет».',
    ).toBe(false)
  })

  it('клиент берёт состояния проверки из общего модуля', () => {
    const text = stripComments(read(...MANAGER))

    expect(text).toContain('usageCellState')
    expect(text).toContain('selectPathsToCheck')
    expect(text).toContain("from '@/utilities/usageCheck'")
  })

  it('нет молчаливого обрезания списка файлов для проверки', () => {
    const text = stripComments(read(...MANAGER))

    expect(
      /\.slice\(0,\s*60\)/.test(text),
      'Список файлов для фоновой проверки молча обрезается на 60 — остальным рисуется ' +
        '«Не используется» без всякой проверки.',
    ).toBe(false)
  })

  it('предел фоновой волны взят из общего модуля, а не зашит числом', () => {
    const text = stripComments(read(...MANAGER))
    expect(text).toContain('USAGE_AUTO_CHECK_LIMIT')
  })
})

describe('#926 — оба разрушающих пути спрашивают про использование', () => {
  it('правило проверки живёт в одном месте', () => {
    const text = stripComments(read(...MANAGER))
    expect(text).toContain('ensureNotUsedOrWarn')
  })

  it('и перенос в корзину, и удаление из контекстного меню идут через него', () => {
    const text = stripComments(read(...MANAGER))
    // Вызывающие места (объявление — `ensureNotUsedOrWarn = useCallback(...)`,
    // поэтому в счёт попадают именно вызовы со скобками).
    const calls = text.match(/ensureNotUsedOrWarn\(/g) ?? []

    // Два вызова: «перетащить в корзину» и «правый клик → Удалить».
    expect(
      calls.length,
      'Оба разрушающих пути должны спрашивать про использование файла. ' +
        'Раньше спрашивал только один — второй удалял файл молча.',
    ).toBeGreaterThanOrEqual(2)
  })

  it('удаление из контекстного меню больше не идёт мимо проверки', () => {
    const text = stripComments(read(...MANAGER))
    const deleteBranch = text.slice(text.indexOf("if (action === 'delete')"))

    expect(
      deleteBranch.slice(0, 1200).includes('ensureNotUsedOrWarn'),
      'Путь «правый клик → Удалить» удаляет файл, не спросив, используется ли он на сайте.',
    ).toBe(true)
  })
})
