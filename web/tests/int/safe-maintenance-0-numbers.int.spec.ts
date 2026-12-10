import { describe, expect, it } from 'vitest'

import { readBoundedInt, readFiniteNumber, readPositiveInt } from '@/utilities/numbers'
import { codeOf, relative, srcFiles } from './helpers/sourceTree'

/**
 * Промт КАРМАНА #0 — «безопасное обслуживание». Контур: **канон разбора
 * чисел — одно место**.
 *
 * Канон живёт в `web/src/utilities/numbers.ts` (`readFiniteNumber`,
 * `readPositiveInt`, `readBoundedInt`). Он уже закрывал «не число» (`NaN`,
 * `Infinity`, `true`, массив, объект), но контракт «строка — это число, если
 * `Number` её понимает» остался **шире нужного**, и в двух местах это давало не
 * «край, а 400», а **не то самое значение**.
 *
 * **Дефект 1 — не-десятичная запись.** `Number()` понимает не только десятичную
 * запись:
 *
 * | Вход | `Number()` | Что получал клиент |
 * |---|---|---|
 * | `'0x10'` | `16` | **медиафайл #16** вместо отказа |
 * | `'0b101'` | `5` | **медиафайл #5** вместо отказа |
 * | `'0o17'` | `15` | **медиафайл #15** вместо отказа |
 * | `'1e3'` | `1000` | **медиафайл #1000** вместо отказа |
 *
 * То есть `?id=0x10` в маршрутах, где id разбирается каноном
 * (`/api/media/usage`, `/api/media/file/[id]`, `/api/vk-import/queue/[id]/*`,
 * `/api/bookings`), **резолвился в чужой id**. Это худший вид ответа: клиент
 * думает, что отредалел #16, и получает #16. Раньше от «не того числа»
 * спасала проверка `Number.isSafeInteger`/`isInteger` — но она проверяет
 * **результат** разбора, а не формат записи: `16` — вполне «целое», просто не
 * то самое.
 *
 * **Дефект 2 — небезопасное целое в пагинации.** `readBoundedInt` без верхней
 * границы отдавал то, что не помещается в целое:
 * `readBoundedInt('99999999999999999999', { fallback: 1, min: 1 })` → `1e20`.
 * Дальше Drizzle считает смещение как `offset = (page - 1) * limit`
 * (`@payloadcms/drizzle` → `find/findMany.js`) → `1e22` → Postgres:
 * «bigint out of range» → **500** на маршруте `/api/vk-import/queue`, где
 * `page` шёл без `max`.
 *
 * **Что стало.** Строка — **только десятичная запись** (`12`, `' 12 '`,
 * `'12.0'`), а результат `readBoundedInt` — **всегда точное целое**
 * (`Number.isSafeInteger`), то есть оно влезает и в `bigint`, и в арифметику
 * `OFFSET`.
 *
 * **Приёмка — красный на откате:** откат правила «только десятичная запись»
 * краснит **именно первый** блок тестов, откат проверки «точное целое» —
 * **именно второй**. Остальные блоки (обычный вход, границы) зелёные в обоих
 * случаях: правка не должна ломать то, что работало.
 */

/** Границы, из которых читается «обычный» вход (как в прежних гартах). */
const LIMITS = { fallback: 50, min: 1, max: 200 } as const

/** Границы пагинации без верхней границы — как в `/api/vk-import/queue`. */
const PAGE_ONLY = { fallback: 1, min: 1 } as const

/* ──────────────── 1. не-десятичная запись — «значения нет» ──────────────── */

describe('#0 — канон разбора чисел принимает только десятичную запись', () => {
  it('шестнадцатеричная, двоичная, восьмеричная и экспоненциальная записи — не числа', () => {
    // Каждая из этих строк `Number` разбирает в **число** — и именно поэтому
    // раньше доезжала до id. Теперь это «значения нет».
    for (const raw of [
      '0x10',
      '0X10',
      '0b101',
      '0B101',
      '0o17',
      '0O17',
      '1e3',
      '1E3',
      '-0x10',
      '+0x10',
      ' 0x10 ',
    ]) {
      expect(readPositiveInt(raw), raw).toBeNull()
    }
  })

  it('то же — для «число или ничего» (`readFiniteNumber`)', () => {
    for (const raw of ['0x10', '0b101', '0o17', '1e3', '1e999']) {
      expect(readFiniteNumber(raw), raw).toBeNull()
    }
  })

  it('id больше не резолвится в чужой id', () => {
    // Конкретный класс дефекта: `?id=0x10` указывал на медиафайл **#16**.
    expect(readPositiveInt('0x10')).toBeNull() // раньше — 16
    expect(readPositiveInt('0b101')).toBeNull() // раньше — 5
    expect(readPositiveInt('0o17')).toBeNull() // раньше — 15
    expect(readPositiveInt('1e3')).toBeNull() // раньше — 1000
  })
})

/* ─────────────────── 2. пагинация — только точное целое ─────────────────── */

describe('#0 — значение пагинации обязано быть точным целым', () => {
  it('небезопасное целое из строки — дефолт, а не 1e20', () => {
    expect(readBoundedInt('99999999999999999999', PAGE_ONLY)).toBe(1)
  })

  it('то же — числом (`1e20`)', () => {
    expect(readBoundedInt(1e20, PAGE_ONLY)).toBe(1)
  })

  it('смещение, посчитанное из результата, влезает в bigint', () => {
    // Drizzle: `offset = (page - 1) * limit` (`@payloadcms/drizzle` →
    // `find/findMany.js`). При `page = 1e20` получалось `1e22` → Postgres
    // «bigint out of range» → 500.
    const page = readBoundedInt('99999999999999999999', PAGE_ONLY)
    const limit = readBoundedInt('99999999999999999999', LIMITS)
    const offset = (page - 1) * limit
    expect(offset).toBe(0)
    expect(Number.isSafeInteger(offset)).toBe(true)
  })

  it('даже худший допустимый `page` не выводит OFFSET за пределы bigint', () => {
    // Верхняя граница — `Number.MAX_SAFE_INTEGER`; при предельном `limit` смещение
    // обязано остаться в `bigint` ( Postgres: ±9.22e18).
    const page = readBoundedInt(String(Number.MAX_SAFE_INTEGER), PAGE_ONLY)
    expect(page).toBe(Number.MAX_SAFE_INTEGER)
    expect((page - 1) * 200).toBeLessThan(2 ** 63 - 1)
  })
})

/* ──────────────── 3. обычный вход и границы — как раньше ──────────────── */

describe('#0 — канон по-прежнему принимает обычный вход', () => {
  it('число и числовая строка — в id', () => {
    expect(readPositiveInt(12)).toBe(12)
    expect(readPositiveInt('12')).toBe(12)
    expect(readPositiveInt(' 12 ')).toBe(12)
    expect(readPositiveInt('12.0')).toBe(12)
  })

  it('дробное остаётся дробным там, где это «число»', () => {
    expect(readFiniteNumber('12.5')).toBe(12.5)
    expect(readBoundedInt('1.9', LIMITS)).toBe(1)
  })

  it('мусор по-прежнему — дефолт', () => {
    expect(readBoundedInt('abc', LIMITS)).toBe(50)
    expect(readBoundedInt('', LIMITS)).toBe(50)
    expect(readBoundedInt('   ', LIMITS)).toBe(50)
    expect(readBoundedInt(null, LIMITS)).toBe(50)
    expect(readBoundedInt(undefined, LIMITS)).toBe(50)
    expect(readBoundedInt(true, LIMITS)).toBe(50)
    expect(readBoundedInt({}, LIMITS)).toBe(50)
    expect(readBoundedInt(Number.NaN, LIMITS)).toBe(50)
    expect(readBoundedInt(Number.POSITIVE_INFINITY, LIMITS)).toBe(50)
  })

  it('зажим в границах — как раньше', () => {
    expect(readBoundedInt('0', LIMITS)).toBe(1)
    expect(readBoundedInt('-5', LIMITS)).toBe(1)
    expect(readBoundedInt('1000', LIMITS)).toBe(200)
    // Без верхней границы большие, но **точные** значения не обрезаются.
    expect(readBoundedInt('999999', PAGE_ONLY)).toBe(999999)
  })

  it('id остаётся «положительным целым» — 0, минус и дробь — нет', () => {
    expect(readPositiveInt(0)).toBeNull()
    expect(readPositiveInt(-1)).toBeNull()
    expect(readPositiveInt(1.5)).toBeNull()
    expect(readPositiveInt(true)).toBeNull()
    expect(readPositiveInt([5])).toBeNull()
    expect(readPositiveInt(null)).toBeNull()
    expect(readPositiveInt(undefined)).toBeNull()
    expect(readPositiveInt('')).toBeNull()
    expect(readPositiveInt('abc')).toBeNull()
    expect(readPositiveInt('Infinity')).toBeNull()
  })
})

/* ─────────── 4. гарт канона: числовой вход идёт только через него ─────────── */

/** Все исходники проекта — считается **один раз на процесс** (обход дорог). */
const ALL_SRC_FILES = srcFiles()

/**
 * Числовой параметр из query-строки.
 *
 * Отдельные имена: `page`, `limit`, `id` — те, что уходят в пагинацию и в
 * поиск документа по id.
 */
const NUMERIC_QUERY_PARAM = /searchParams\.get\('(page|limit|id)'\)/g

/**
 * Текст выражения, в котором встретилось чтение параметра: от предыдущей `;`
 * (или `{`) до следующей `;`.
 */
const statementAround = (code: string, index: number): string => {
  const before = Math.max(code.lastIndexOf(';', index), code.lastIndexOf('{', index))
  const after = code.indexOf(';', index)
  return code.slice(before + 1, after === -1 ? code.length : after)
}

describe('#0 — числовые параметры входа разбираются только каноном', () => {
  it('`page`/`limit`/`id` из query-строки идут через `readBoundedInt`/`readPositiveInt`', () => {
    // Маркер — **признак**, а не имя файла: параметр читается, а рядом стоит
    // разбор каноном. Разбор мимо канона — это и есть «вторая реализация
    // правила», из-за которой в одном маршруте граница есть, а в другом нет.
    const offenders: string[] = []

    for (const file of ALL_SRC_FILES) {
      const code = codeOf(file)
      NUMERIC_QUERY_PARAM.lastIndex = 0
      let match = NUMERIC_QUERY_PARAM.exec(code)
      while (match) {
        const statement = statementAround(code, match.index)
        if (!/read(BoundedInt|PositiveInt)\(/.test(statement)) {
          offenders.push(`${relative(file)}: ${match[0]}`)
        }
        match = NUMERIC_QUERY_PARAM.exec(code)
      }
    }

    expect(offenders).toEqual([])
  })

  it('`page` в списке очереди VK-импорта разбирается каноном (место дефекта 2)', () => {
    const route = codeOf(
      ALL_SRC_FILES.find((file) => relative(file) === 'app/api/vk-import/queue/route.ts') ?? '',
    )
    expect(route).toMatch(/readBoundedInt\(\s*url\.searchParams\.get\('page'\)/)
  })
})
