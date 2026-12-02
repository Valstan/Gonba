import type { CollectionConfig, PayloadRequest } from 'payload'

import { adminOnly } from '../../access/adminOnly'
import { adminOrSelf } from '../../access/adminOrSelf'
import { hasAnyRole } from '../../server/auth/roles'

/**
 * Адаптер типа для слота `access.admin`.
 *
 * Логика — общий канон `hasAnyRole`. Отдельная функция нужна только потому,
 * что `access.admin` у Payload ждёт подпись, возвращающую **строго** `boolean`,
 * а тип `Access` допускает ещё и `Where` (`AccessResult`). Раньше здесь стояла
 * копия проверки целиком — с тем же результатом, но своей копией правила.
 */
const adminAccess = ({ req }: { req: PayloadRequest }) => hasAnyRole(req.user, ['admin'])

export const Users: CollectionConfig = {
  slug: 'users',
  labels: {
    singular: 'Пользователь',
    plural: 'Пользователи',
  },
  access: {
    admin: adminAccess,
    create: adminOnly,
    delete: adminOnly,
    read: adminOrSelf,
    update: adminOrSelf,
  },
  admin: {
    defaultColumns: ['name', 'email'],
    useAsTitle: 'name',
  },
  auth: true,
  fields: [
    {
      name: 'name',
      type: 'text',
    },
    {
      name: 'roles',
      type: 'select',
      hasMany: true,
      required: true,
      defaultValue: ['user'],
      saveToJWT: true,
      options: ['admin', 'editor', 'manager', 'support', 'user'],
      access: {
        // Роль назначает/снимает только admin. Без этого PATCH /api/users/:id
        // (update: adminOrSelf) позволял пользователю самому поднять себе admin.
        // Проверка роли — общий канон `hasAnyRole` (поведение прежнее).
        create: ({ req }) => hasAnyRole(req.user, ['admin']),
        update: ({ req }) => hasAnyRole(req.user, ['admin']),
      },
    },
  ],
  timestamps: true,
}
