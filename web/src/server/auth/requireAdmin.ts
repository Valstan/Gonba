import configPromise from '@payload-config'
import { createPayloadRequest } from 'payload'

import { hasAnyRole } from './roles'

export const requireAdmin = async (request: Request) => {
  const req = await createPayloadRequest({
    config: configPromise,
    request,
  })

  const user = req.user
  if (!user) {
    return { authorized: false, status: 401, message: 'Unauthorized' }
  }

  // admin|manager — инфраструктурная роль (Я.Диск, VK-импорт). Набор ролей
  // зафиксирован здесь и не меняется: это политика этого гейта.
  const isAdmin = hasAnyRole(user, ['admin', 'manager'])

  if (!isAdmin) {
    return { authorized: false, status: 403, message: 'Forbidden' }
  }

  return { authorized: true, user }
}
