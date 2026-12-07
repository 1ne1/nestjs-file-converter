import { z } from 'zod';

import { emailSchema } from '@/core/validation/email.schema';

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1),
});

export type LoginDto = z.infer<typeof loginSchema>;
