import { z } from 'zod';

import { emailSchema } from '@/core/validation/email.schema';

export const initiateEmailChangeSchema = z.object({
  newEmail: emailSchema,
});

export type InitiateEmailChangeDto = z.infer<typeof initiateEmailChangeSchema>;
