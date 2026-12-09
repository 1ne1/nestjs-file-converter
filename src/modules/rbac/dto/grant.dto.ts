import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

import { actionNameSchema } from './action-name';

/**
 * A grant names the actions it allows, or says `all: true` explicitly. An
 * empty or missing list is an error, never "everything": that reading made a
 * forgotten field grant every action, and later widened the grant whenever the
 * permission gained one. `all: true` is expanded to the permission's actions
 * as they are now and does not follow later additions.
 */
const grantActions = {
  actions: z
    .array(actionNameSchema)
    .min(1, "actions must not be empty; list the actions or send 'all': true")
    .max(64)
    .transform((actions) => [...new Set(actions)])
    .optional(),
  all: z.literal(true).optional(),
};

const exactlyOne = (value: { actions?: string[]; all?: true }) =>
  (value.actions !== undefined) !== (value.all === true);
const exactlyOneMessage = {
  message: "provide either a non-empty 'actions' list or 'all': true, not both",
  path: ['actions'],
};

export const createGrantSchema = z
  .object({
    roleId: z.uuid(),
    permissionId: z.uuid(),
    ...grantActions,
  })
  .refine(exactlyOne, exactlyOneMessage);
export type CreateGrantDto = z.infer<typeof createGrantSchema>;

export const updateGrantSchema = z
  .object(grantActions)
  .refine(exactlyOne, exactlyOneMessage);
export type UpdateGrantDto = z.infer<typeof updateGrantSchema>;

/** The explicit action list a grant request stands for. */
export function resolveGrantActions(
  dto: { actions?: string[]; all?: true },
  permissionActions: string[],
): string[] {
  const actions = dto.all ? [...permissionActions] : (dto.actions ?? []);
  if (actions.length === 0) {
    throw new BadRequestException('This permission has no actions to grant');
  }
  return actions;
}
