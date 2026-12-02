import type { Access } from 'payload'

import { hasAnyRole } from '../server/auth/roles'

export const adminOrSelf: Access = ({ req: { user } }) => {
  if (!user) return false
  if (hasAnyRole(user, ['admin'])) return true

  return {
    id: {
      equals: user.id,
    },
  }
}
