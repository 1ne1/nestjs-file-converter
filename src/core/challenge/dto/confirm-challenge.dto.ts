import { z } from 'zod';

export const confirmChallengeOtpSchema = z.object({
  challengeId: z.uuid(),
  code: z.string().regex(/^\d{6}$/, 'Code must be 6 digits'),
});

export type ConfirmChallengeOtpDto = z.infer<typeof confirmChallengeOtpSchema>;

export const confirmChallengeLinkSchema = z.object({
  challengeId: z.uuid(),
  token: z.string().min(1),
});

export type ConfirmChallengeLinkDto = z.infer<
  typeof confirmChallengeLinkSchema
>;

/** POST body: the 6-digit OTP, or the magic-link token relayed by the page. */
export const confirmChallengeBodySchema = z.union([
  confirmChallengeOtpSchema,
  confirmChallengeLinkSchema,
]);

export type ConfirmChallengeBodyDto = z.infer<
  typeof confirmChallengeBodySchema
>;

export function challengeSecretOf(dto: ConfirmChallengeBodyDto): string {
  return 'code' in dto ? dto.code : dto.token;
}
