import type { Access } from 'payload'

import { hasAnyRole } from '../server/auth/roles'

export const adminOrEditor: Access = ({ req: { user } }) => {
  return hasAnyRole(user, ['admin', 'editor'])
}
