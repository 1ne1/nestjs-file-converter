import { z } from 'zod';

import { emailSchema } from '@/core/validation/email.schema';

export const updateUserSchema = z
  .object({
    displayName: z.string().trim().min(1).max(100),
    email: emailSchema,
    status: z.enum(['ACTIVE', 'BLOCKED']),
  })
  .partial()
  .strict();

export type UpdateUserDto = z.infer<typeof updateUserSchema>;
