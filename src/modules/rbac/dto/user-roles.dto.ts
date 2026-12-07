import { z } from 'zod';

export const setUserRolesSchema = z.object({
  roleIds: z
    .array(z.uuid())
    .max(100)
    .transform((ids) => [...new Set(ids)]),
});
export type SetUserRolesDto = z.infer<typeof setUserRolesSchema>;
