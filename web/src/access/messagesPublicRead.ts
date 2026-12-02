import type { Access } from 'payload'

import { hasAnyRole } from '../server/auth/roles'

/**
 * Read-доступ к коллекции Messages.
 *
 * Чат публичный — любой посетитель видит сообщения, поэтому read открыт для всех.
 * Но сообщения, скрытые модерацией (`isModerated = true`), не должны утекать через
 * raw `GET /api/messages`: публичные endpoint'ы чата фильтруют их сами
 * (`overrideAccess: true` + `isModerated: { not_equals: true }`), а вот прямой
 * REST-запрос без фильтра отдавал бы их тела наружу.
 *
 * Решение: админам/редакторам — полный read (видят скрытые для модерации); всем
 * остальным (включая анонимов и не-staff аккаунты) — Where-фильтр, исключающий
 * скрытые сообщения. Серверные пути чата идут с `overrideAccess` и не затрагиваются.
 *
 * Поле-уровневый аналог для метаданных (`ipHash`/`userAgent`/`hiddenReason`) —
 * `adminOrEditorField`; этот же документ-уровневый фильтр закрывает само тело.
 *
 * Проверка роли — общий механизм `hasAnyRole` (`server/auth/roles.ts`); набор
 * ролей (admin|editor) — политика этого чтения и не меняется.
 */
export const messagesPublicRead: Access = ({ req: { user } }) => {
  if (hasAnyRole(user, ['admin', 'editor'])) {
    return true
  }
  return {
    isModerated: { not_equals: true },
  }
}
