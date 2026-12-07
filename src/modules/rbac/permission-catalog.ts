/**
 * Canonical permission catalog. A permission code is `resource@action`; the
 * resource is stored as `Permission.name`, the actions as `PermissionAction`
 * rows. Every authorization check in the code base must use these constants.
 */
export const PERMISSIONS = {
  USERS_LIST: 'users@list',
  USERS_READ_ANY: 'users@read_any',
  USERS_UPDATE_ANY: 'users@update_any',
  USERS_DELETE_ANY: 'users@delete_any',
  USERS_PHOTO_UPDATE_ANY: 'users@photo_update_any',
  USERS_DELETION_STATUS_ANY: 'users@deletion_status_any',
  RBAC_MANAGE: 'rbac@manage',
  TRANSFORMATIONS_CONVERT: 'transformations@convert',
  TRANSFORMATIONS_SAVE: 'transformations@save',
  TRANSFORMATIONS_HISTORY: 'transformations@history',
  TRANSFORMATIONS_DOWNLOAD: 'transformations@download',
  TRANSFORMATIONS_HISTORY_ANY: 'transformations@history_any',
  TRANSFORMATIONS_DOWNLOAD_ANY: 'transformations@download_any',
} as const;

export type PermissionCode = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const ALL_PERMISSION_CODES = Object.values(PERMISSIONS);

export interface SplitPermission {
  resource: string;
  action: string;
}

export function splitPermission(code: string): SplitPermission {
  const separator = code.indexOf('@');
  if (separator <= 0 || separator === code.length - 1) {
    throw new Error(`Invalid permission "${code}": expected resource@action`);
  }
  return {
    resource: code.slice(0, separator),
    action: code.slice(separator + 1),
  };
}

/** resource -> sorted list of actions, derived from the catalog. */
export function catalogByResource(): Map<string, string[]> {
  const byResource = new Map<string, string[]>();
  for (const code of ALL_PERMISSION_CODES) {
    const { resource, action } = splitPermission(code);
    byResource.set(resource, [...(byResource.get(resource) ?? []), action]);
  }
  return byResource;
}

export const ADMIN_ROLE = 'admin';
export const DEFAULT_USER_ROLE = 'user';

/** Role -> permission codes granted by the seed. */
export const DEFAULT_ROLE_GRANTS: Record<
  string,
  { description: string; codes: readonly PermissionCode[] }
> = {
  [ADMIN_ROLE]: {
    description: 'Full administrative access',
    codes: ALL_PERMISSION_CODES,
  },
  [DEFAULT_USER_ROLE]: {
    description: 'Default role assigned to every registered user',
    codes: [
      PERMISSIONS.TRANSFORMATIONS_CONVERT,
      PERMISSIONS.TRANSFORMATIONS_SAVE,
      PERMISSIONS.TRANSFORMATIONS_HISTORY,
      PERMISSIONS.TRANSFORMATIONS_DOWNLOAD,
    ],
  },
};
