import { z } from 'zod';

import { actionListSchema, actionNameSchema } from './action-name';

export const createPermissionSchema = z.object({
  // The resource part of `resource@action`.
  name: actionNameSchema,
  actions: actionListSchema,
  description: z.string().max(500).optional(),
});
export type CreatePermissionDto = z.infer<typeof createPermissionSchema>;

export const updatePermissionSchema = createPermissionSchema.partial();
export type UpdatePermissionDto = z.infer<typeof updatePermissionSchema>;
