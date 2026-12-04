import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { readIntegerId } from '@/utilities/requestBody'
import {
  hashOwner,
  isUgcKind,
  relId,
  UGC_KIND_OPTIONS,
  UGC_REPORT_TARGET_OPTIONS,
  UGC_STATUS_OPTIONS,
} from '@/server/ugc/ugc'

/**
 * Промт КАРМАНА #1204 «Безопасное обслуживание»: контур «Народной ленты» —
 * **границы входа и правила в одном месте**.
 *
 * **Что было сломано (у каждой находки — причина).**
 *
 *   1. **`readIntegerId` пропускал отрицательный id.** Функция отдавала ноль и
 *      отрицательные значения «как есть», а отвергнуть их должен был вызывающий
 *      гвардом `if (!id)`. Но такой гвард отсекает **ноль** и **не** отсекает
 *      отрицательные: `!(-5)` — ложь. То есть обещанная документацией защита не
 *      работала, и `-5` доезжал до БД как id (колонка `serial`/`integer` — мусор там
 *      валиден, БД его не отвергнет).
 *   2. **`relId` — вторая реализация правила «это id», и слабее канона.** Она
 *      пропускала ноль, отрицательные и **дробные** значения. `1.5` проходит
 *      проверку формата id у Payload (`isValidID`: «число и не `NaN`»), а значит
 *      уходит в запрос `where id = 1.5` по колонке `integer` → Postgres отвечает
 *      ошибкой типа → **500 на публичном маршруте** вместо 400.
 *   3. **`hashOwner` — вторая реализация примитива хеша, мимо `utilities/hash.ts`.**
 *      Тот же алгоритм, но другой формат входа (`owner:`-префикс стоит **перед**
 *      солью). Правка примитива изменила бы owner-хеш только в UGC, и владение
 *      «моё/не моё» сломалось бы молча, без ошибок в логах.
 *   4. **Наборы значений UGC были объявлены в одном месте, а коллекции писали
 *      свои копии.** Добавление значения требовало помнить и про набор, и про
 *      копию в `options` — забыть про копию можно было молча.
 *
 * Тест проверяет **свойства** («край не проходит», «правило одно»), а не
 * «файл существует».
 */

/** Источник файла — читаем как текст, чтобы проверить «правило объявлено один раз». */
const SRC = join(__dirname, '..', '..', 'src')
const sourceOf = (relativePath: string): string => readFileSync(join(SRC, relativePath), 'utf8')

describe('Ф1 — readIntegerId: на границе отвергает всё, что не положительное целое', () => {
  it('положительное целое проходит', () => {
    expect(readIntegerId(42)).toBe(42)
    expect(readIntegerId(1)).toBe(1)
  })

  it('ноль и отрицательное → null (гвард `if (!id)` их не отсекал)', () => {
    expect(readIntegerId(0)).toBeNull()
    expect(readIntegerId(-5)).toBeNull()
  })

  it('дробное, не-число и не-целое → null', () => {
    expect(readIntegerId(1.5)).toBeNull()
    expect(readIntegerId('42')).toBeNull()
    expect(readIntegerId(true)).toBeNull()
    expect(readIntegerId([5])).toBeNull()
    expect(readIntegerId(null)).toBeNull()
    expect(readIntegerId(undefined)).toBeNull()
    expect(readIntegerId(Number.NaN)).toBeNull()
    expect(readIntegerId(Number.POSITIVE_INFINITY)).toBeNull()
  })

  it('значение за пределами безопасного целого → null (не «id» в колонке serial)', () => {
    expect(readIntegerId(Number.MAX_SAFE_INTEGER + 2)).toBeNull()
    expect(readIntegerId(1e21)).toBeNull()
  })
})

describe('Ф2 — relId: одна реализация правила «это id», по канону проекта', () => {
  it('положительное целое проходит', () => {
    expect(relId(7)).toBe(7)
    expect(relId({ id: 7 })).toBe(7)
  })

  it('ноль, отрицательное и дробное → undefined (в БД не доезжают)', () => {
    expect(relId(0)).toBeUndefined()
    expect(relId(-5)).toBeUndefined()
    expect(relId(1.5)).toBeUndefined()
    expect(relId({ id: -5 })).toBeUndefined()
    expect(relId({ id: 1.5 })).toBeUndefined()
  })

  it('не-число и объект без id → undefined', () => {
    expect(relId('7')).toBeUndefined()
    expect(relId({ id: '7' })).toBeUndefined()
    expect(relId(null)).toBeUndefined()
    expect(relId(undefined)).toBeUndefined()
    expect(relId({})).toBeUndefined()
    expect(relId(true)).toBeUndefined()
  })

  it('NaN и Infinity → undefined (isValidID их бы пропустил)', () => {
    expect(relId(Number.NaN)).toBeUndefined()
    expect(relId(Number.POSITIVE_INFINITY)).toBeUndefined()
  })
})

describe('Ф3 — owner-хеш считается общим примитивом, значение прежнее', () => {
  it('хеш owner-токена не изменился (совместимость с базой)', () => {
    // Соль задаём явно, чтобы тест не зависел от окружения и не поднимал
    // предупреждение про PAYLOAD_SECRET.
    const salt = 'тестовая-соль'
    const previous = process.env.UGC_OWNER_SALT
    process.env.UGC_OWNER_SALT = salt
    try {
      const token = 'o-00000000-0000-4000-8000-000000000000'
      // Эталон — прежняя формула, посчитанная напрямую (sha256 + усечение до 32 hex).
      // Если значение изменится, все лежащие в базе `ownerHash` перестанут совпадать
      // и владение контентом «моё/не моё» сломается молча.
      const legacy = createHash('sha256').update(`owner:${salt}:${token}`).digest('hex').slice(0, 32)
      expect(hashOwner(token)).toBe(legacy)
    } finally {
      if (previous === undefined) delete process.env.UGC_OWNER_SALT
      else process.env.UGC_OWNER_SALT = previous
    }
  })

  it('прямого sha256 в server/ugc больше нет — считает общий примитив', () => {
    const ugcSource = sourceOf('server/ugc/ugc.ts')
    expect(ugcSource).not.toMatch(/createHash\(/)
    expect(ugcSource).toMatch(/hashWithSalt\(/)
  })
})

describe('Ф4 — наборы значений UGC объявлены один раз, коллекции их берут', () => {
  it('опции вида выведены из набора и совпадают с прежними', () => {
    expect(UGC_KIND_OPTIONS).toEqual([
      { label: 'Фото', value: 'photo' },
      { label: 'Видео', value: 'video' },
    ])
    expect(UGC_STATUS_OPTIONS).toEqual([
      { label: 'Видно', value: 'visible' },
      { label: 'Скрыто', value: 'hidden' },
      { label: 'Удалено', value: 'removed' },
    ])
    expect(UGC_REPORT_TARGET_OPTIONS).toEqual([
      { label: 'Публикация', value: 'submission' },
      { label: 'Комментарий', value: 'comment' },
    ])
  })

  it('каждое значение набора имеет подпись (иначе админка предложила бы не то)', () => {
    expect(UGC_KIND_OPTIONS.every((o) => typeof o.label === 'string' && o.label.length > 0)).toBe(true)
    expect(UGC_STATUS_OPTIONS.every((o) => typeof o.label === 'string' && o.label.length > 0)).toBe(true)
    expect(
      UGC_REPORT_TARGET_OPTIONS.every((o) => typeof o.label === 'string' && o.label.length > 0),
    ).toBe(true)
  })

  it('isUgcKind по-прежнему узнаёт оба вида', () => {
    expect(isUgcKind('photo')).toBe(true)
    expect(isUgcKind('video')).toBe(true)
    expect(isUgcKind('audio')).toBe(false)
  })

  it('в коллекциях нет своих копий значений — они берут общие опции', () => {
    const submissions = sourceOf('collections/Submissions.ts')
    expect(submissions).toMatch(/options: UGC_KIND_OPTIONS/)
    expect(submissions).toMatch(/options: UGC_STATUS_OPTIONS/)
    // Копий значений в options быть не должно.
    expect(submissions).not.toMatch(/value: 'photo'/)
    expect(submissions).not.toMatch(/value: 'visible'/)

    const comments = sourceOf('collections/SubmissionComments.ts')
    expect(comments).toMatch(/options: UGC_STATUS_OPTIONS/)
    expect(comments).not.toMatch(/value: 'visible'/)

    const reports = sourceOf('collections/ContentReports.ts')
    expect(reports).toMatch(/options: UGC_REPORT_TARGET_OPTIONS/)
    expect(reports).not.toMatch(/value: 'submission'/)
  })
})
