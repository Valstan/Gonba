import type { Access } from 'payload'

import { hasAnyRole } from '../server/auth/roles'

// Публичное чтение UGC-коллекций (submissions/comments): аноним видит ТОЛЬКО строки
// со status='visible' (постмодерация — скрытое/удалённое не утекает в публичный API),
// персонал (admin||editor) видит всё для разбора в /admin. Возвращаем Where-фильтр
// для анонима (Payload подмешивает его в запрос), true — для персонала. Тот же
// паттерн, что messagesPublicRead.
//
// Проверка роли — общий механизм `hasAnyRole` (`server/auth/roles.ts`); набор ролей
// (admin|editor) — политика этого чтения и не меняется.
export const publicVisibleOrStaff: Access = ({ req: { user } }) => {
  if (hasAnyRole(user, ['admin', 'editor'])) {
    return true
  }
  return { status: { equals: 'visible' } }
}
