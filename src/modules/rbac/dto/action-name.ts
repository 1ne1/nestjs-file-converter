import { z } from 'zod';

/** Action identifiers are lowercase snake_case so `resource@action` stays unambiguous. */
export const actionNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/, 'action must be lowercase snake_case');

export const actionListSchema = z
  .array(actionNameSchema)
  .max(64)
  .default([])
  .transform((actions) => [...new Set(actions)]);
