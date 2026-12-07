import { z } from 'zod';

import { emailSchema } from '@/core/validation/email.schema';

export const registerSchema = z.object({
  email: emailSchema,
  password: z.string().min(8),
});

export type RegisterDto = z.infer<typeof registerSchema>;
