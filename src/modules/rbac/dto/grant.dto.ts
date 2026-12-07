import { z } from 'zod';

import { actionListSchema } from './action-name';

export const createGrantSchema = z.object({
  roleId: z.uuid(),
  permissionId: z.uuid(),
  actions: actionListSchema,
});
export type CreateGrantDto = z.infer<typeof createGrantSchema>;

export const updateGrantSchema = z.object({
  actions: actionListSchema,
});
export type UpdateGrantDto = z.infer<typeof updateGrantSchema>;
