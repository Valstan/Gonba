import type { Access } from 'payload'

import { hasAnyRole } from '../server/auth/roles'

export const adminOrManager: Access = ({ req: { user } }) => {
  return hasAnyRole(user, ['admin', 'manager'])
}
