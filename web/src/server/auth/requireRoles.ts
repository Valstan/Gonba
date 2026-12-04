import configPromise from '@payload-config'
import type { PayloadRequest, TypedUser } from 'payload'
import { createPayloadRequest } from 'payload'

import { hasAnyRole } from './roles'

/**
 * Гейт роли для серверных маршрутов — **одно место**.
 *
 * **Зачем.** Проверка «кто зовёт» была написана в проекте в нескольких формах:
 *
 * ```ts
 * const req = await createPayloadRequest({ config: configPromise, request })
 * const user = req.user
 * if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 })
 * if (!hasAnyRole(user, ['admin', 'editor'])) {
 *   return Response.json({ error: 'Forbidden' }, { status: 403 })
 * }
 * ```
 *
 * Одни и те же четыре строки стояли в трёх маршрутах контура медиатеки
 * (`/api/media/usage`, `/api/media/force-delete`, `/api/media/replace`), а рядом
 * лежал `requireAdmin` — та же проверка, но с набором ролей, зашитым внутрь.
 * Механизм один, а набор ролей — политика каждого контура, и её нельзя было
 * сдвинуть «на автомате»: постулат «права и доступы не расширяются молча».
 *
 * **Что здесь общего, а что остаётся на месте.**
 *
 *   - **Общее (этот модуль):** как получить пользователя, как отличить «не
 *     вошёл» (401) от «вошёл, но не та роль» (403), и какой JSON отдавать.
 *   - **На месте (вызывающий):** **набор ролей**. Он передаётся аргументом и
 *     в этом модуле не зашит — ни одна роль не добавлена и ни одна не убрана.
 *
 * Наборы ролей в проекте (все прежние, менять их нельзя молча):
 *
 * | Контур | Роли |
 * |---|---|
 * | Инфраструктура (Я.Диск, VK-шлюз) — `requireAdmin` | `admin`, `manager` |
 * | Медиатека — чтение использования | `admin`, `editor`, `manager` |
 * | Медиатека — разрушающие операции | `admin`, `editor` |
 */

/** Набор ролей инфраструктурного контура (Я.Диск, VK-шлюз). Политика, не механизм. */
export const ADMIN_ROLES = ['admin', 'manager'] as const

export type RoleGuardResult =
  | { authorized: true; user: TypedUser; req: PayloadRequest }
  | { authorized: false; status: 401 | 403; message: string }

/**
 * Проверить роль пользователя запроса.
 *
 * Возвращает `{ authorized: true, user, req }` либо `{ authorized: false, status,
 * message }` — готовый ответ для маршрута (тело и код прежние: 401
 * `Unauthorized`, 403 `Forbidden`).
 */
export const requireRoles = async (
  request: Request,
  allowed: readonly string[],
): Promise<RoleGuardResult> => {
  const req = await createPayloadRequest({ config: configPromise, request })

  const user = req.user
  if (!user) {
    return { authorized: false, status: 401, message: 'Unauthorized' }
  }

  if (!hasAnyRole(user, allowed)) {
    return { authorized: false, status: 403, message: 'Forbidden' }
  }

  return { authorized: true, user, req }
}
