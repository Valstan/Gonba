import { describe, expect, it } from 'vitest'

import { hasAnyRole } from '@/server/auth/roles'
import { findByIdOrNull, isNotFoundError } from '@/server/payload/findById'

/**
 * Промт КАРМАНА #398 — «безопасное обслуживание».
 *
 * Здесь закреплены два общих модуля, в которые свелись разрозненные проверки:
 *   - `findByIdOrNull` — «документа нет» ≠ «хранилище упало»;
 *   - `hasAnyRole` — единая механика проверки роли (наборы ролей остались
 *     на своих местах: у каждого гейта своя политика).
 */

/** Payload бросает `NotFound` (подкласс `APIError`) со status 404. */
const notFound = () => Object.assign(new Error('Not Found'), { name: 'NotFound', status: 404 })

/** Обрыв БД — ошибка без статуса 404 (у Drizzle и сетевых сбоев статуса нет). */
const dbDown = () => Object.assign(new Error('connection terminated'), { name: 'DrizzleError' })

const payloadWith = (findByID: (args: unknown) => Promise<unknown>) =>
  ({ findByID }) as unknown as Parameters<typeof findByIdOrNull>[0]

describe('isNotFoundError', () => {
  it('NotFound (status 404) — это «не найдено»', () => {
    expect(isNotFoundError(notFound())).toBe(true)
  })

  it('сбой БД не «не найдено»', () => {
    expect(isNotFoundError(dbDown())).toBe(false)
  })

  it('ошибка со статусом 500 — не «не найдено»', () => {
    expect(isNotFoundError(Object.assign(new Error('boom'), { status: 500 }))).toBe(false)
  })

  it('не-объект и null — не «не найдено»', () => {
    expect(isNotFoundError(null)).toBe(false)
    expect(isNotFoundError(undefined)).toBe(false)
    expect(isNotFoundError('Not Found')).toBe(false)
  })
})

describe('findByIdOrNull', () => {
  it('документ найден — возвращается как есть', async () => {
    const payload = payloadWith(async () => ({ id: 7, filename: 'photo.jpg' }))
    await expect(findByIdOrNull(payload, 'media', 7)).resolves.toEqual({ id: 7, filename: 'photo.jpg' })
  })

  it('документа нет — null (вызывающий отдаёт 404)', async () => {
    const payload = payloadWith(async () => {
      throw notFound()
    })
    await expect(findByIdOrNull(payload, 'media', 7)).resolves.toBeNull()
  })

  it('сбой хранилища пробрасывается, а не выдаётся за «не найдено»', async () => {
    const payload = payloadWith(async () => {
      throw dbDown()
    })
    await expect(findByIdOrNull(payload, 'media', 7)).rejects.toThrow('connection terminated')
  })

  it('null-документ тоже считается отсутствующим', async () => {
    const payload = payloadWith(async () => null)
    await expect(findByIdOrNull(payload, 'media', 7)).resolves.toBeNull()
  })

  it('параметры вызова по умолчанию — как в прежних пяти местах', async () => {
    let seen: Record<string, unknown> | null = null
    const payload = payloadWith(async (args) => {
      seen = args as Record<string, unknown>
      return { id: 1 }
    })
    await findByIdOrNull(payload, 'submissions', 1)
    expect(seen).toMatchObject({ collection: 'submissions', id: 1, depth: 0, overrideAccess: true })
  })

  it('req и context передаются дальше (транзакция и skipYandexCheck)', async () => {
    let seen: Record<string, unknown> | null = null
    const payload = payloadWith(async (args) => {
      seen = args as Record<string, unknown>
      return { id: 1 }
    })
    const req = { transactionID: 'tx-1' } as never
    await findByIdOrNull(payload, 'media', 1, { req, context: { skipYandexCheck: true } })
    expect(seen).toMatchObject({
      req,
      context: { skipYandexCheck: true },
    })
  })
})

describe('hasAnyRole', () => {
  const admin = { roles: ['admin'] }
  const editor = { roles: ['editor'] }
  const manager = { roles: ['manager'] }
  const both = { roles: ['admin', 'editor'] }

  it('роль из набора подходит', () => {
    expect(hasAnyRole(admin, ['admin', 'editor'])).toBe(true)
    expect(hasAnyRole(editor, ['admin', 'editor'])).toBe(true)
    expect(hasAnyRole(both, ['admin', 'editor'])).toBe(true)
  })

  it('роль вне набора не подходит', () => {
    expect(hasAnyRole(manager, ['admin', 'editor'])).toBe(false)
    expect(hasAnyRole(editor, ['admin', 'manager'])).toBe(false)
  })

  it('без ролей — false', () => {
    expect(hasAnyRole(null, ['admin'])).toBe(false)
    expect(hasAnyRole(undefined, ['admin'])).toBe(false)
    expect(hasAnyRole({}, ['admin'])).toBe(false)
    expect(hasAnyRole({ roles: null }, ['admin'])).toBe(false)
    expect(hasAnyRole({ roles: 'admin' }, ['admin'])).toBe(false)
    expect(hasAnyRole({ roles: [] }, ['admin'])).toBe(false)
  })

  it('пустой набор ролей не даёт доступа', () => {
    expect(hasAnyRole(admin, [])).toBe(false)
  })
})
