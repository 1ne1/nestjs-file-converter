import { z } from 'zod';

/** Canonical email: trimmed, lower-cased, then validated. */
export const emailSchema = z.string().trim().toLowerCase().pipe(z.email());
