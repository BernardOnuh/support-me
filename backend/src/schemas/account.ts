import { z } from "zod";

// Deletion is irreversible anonymization, so the client must echo an exact
// confirmation word rather than just sending a flag — the same guard rail as
// GitHub's "type the repository name" delete flows. Wallet users with an older
// session token may also supply a fresh /api/auth/challenge signature inline
// instead of re-signing in first (#675).
export const deleteAccountSchema = z.object({
  confirm: z.string().regex(/^DELETE$/, 'Type "DELETE" to confirm account deletion'),
  challengeId: z.string().trim().min(1).optional(),
  signedMessage: z.string().trim().min(1).optional(),
});
