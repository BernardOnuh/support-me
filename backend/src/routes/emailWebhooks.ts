import { Router } from "express";
import { Prisma } from "@prisma/client";
import { Webhook } from "standardwebhooks";
import prisma from "../prisma";
import { asyncHandler } from "../middleware/asyncHandler";
import { log } from "../lib/logger";
import { normalizeRecipient } from "../services/email/mailer";
import { BadRequestError, ServiceUnavailableError } from "../errors/AppError";

const router = Router();

// Resend signs webhooks per the Svix/standardwebhooks spec, keyed to a
// per-endpoint secret from the Resend dashboard. Without it configured we
// can't tell a real bounce notification from a forged one, so refuse to
// process any payload.
//
// standardwebhooks (not the svix package) because svix ships ESM-only with
// no CommonJS build, which this project's ts-jest/CJS test setup can't load;
// standardwebhooks is the same verification implementation svix wraps, with
// a CJS build, so it's used directly here. Resend's docs name the headers
// svix-id/svix-timestamp/svix-signature; standardwebhooks itself expects
// webhook-id/webhook-timestamp/webhook-signature, so they're mapped below.
function getWebhookSecret(): string | undefined {
  return process.env.RESEND_WEBHOOK_SECRET?.trim() || undefined;
}

interface ResendWebhookPayload {
  type: "email.sent" | "email.delivered" | "email.bounced" | "email.complained" | string;
  // Optional because a signature-valid payload is not guaranteed to carry
  // `data`: reading through it unguarded turned a missing object into a
  // TypeError, a 500, and a provider retry for a payload we could never
  // process anyway (#534).
  data?: {
    email_id?: string;
    to?: string[];
    subject?: string;
    bounce?: { message?: string; type?: string; subType?: string };
  };
}

/**
 * Receives Resend's delivery-status webhooks (delivered/bounced/complained)
 * and records them as EmailEvent rows linked by providerMessageId back to
 * the SENT row from mailer.ts, so a bounce is queryable against the send
 * that caused it. Mounted with express.raw() in app.ts (ahead of
 * express.json()) because Svix signature verification needs the exact raw
 * request body, not a re-serialized parsed one.
 */
router.post(
  "/resend",
  asyncHandler(async (req, res) => {
    const secret = getWebhookSecret();
    if (!secret) {
      log("warn", "email webhook rejected: RESEND_WEBHOOK_SECRET is not configured");
      throw new ServiceUnavailableError("Email webhook is not configured");
    }
    const payloadBody = req.body;
    if (!Buffer.isBuffer(payloadBody)) {
      throw new BadRequestError("Expected raw request body for webhook signature verification");
    }

    const webhook = new Webhook(secret);
    let event: ResendWebhookPayload;
    const svixId = req.header("svix-id") || "";
    try {
      event = webhook.verify(payloadBody, {
        "webhook-id": svixId,
        "webhook-timestamp": req.header("svix-timestamp") || "",
        "webhook-signature": req.header("svix-signature") || "",
      }) as unknown as ResendWebhookPayload;
    } catch (err) {
      log("warn", "email webhook signature verification failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      throw new BadRequestError("Invalid webhook signature");
    }

    const data = event.data;
    if (!data || typeof data !== "object") {
      log("warn", "email webhook missing data object", { type: event.type });
      return res.status(200).json({ received: true });
    }

    const eventTypeByResendType: Record<string, "DELIVERED" | "BOUNCED" | "COMPLAINED"> = {
      "email.delivered": "DELIVERED",
      "email.bounced": "BOUNCED",
      "email.complained": "COMPLAINED",
    };
    const type = eventTypeByResendType[event.type];
    if (!type) {
      // email.sent and any future event types Resend adds: nothing actionable
      // yet, acknowledge and move on rather than erroring on an unknown type.
      return res.status(200).json({ received: true });
    }

    // One event row per recipient (#534): a message can be addressed to
    // several people, and only recording `to[0]` silently dropped a bounce
    // for every other one, so the suppressed address was never recorded.
    // Addresses are normalized and de-duplicated so the same person listed
    // twice does not produce two identical rows.
    const recipients = [
      ...new Set(
        (Array.isArray(data.to) ? data.to : [])
          .filter((address): address is string => typeof address === "string" && address.trim().length > 0)
          .map(normalizeRecipient)
      ),
    ];

    if (recipients.length === 0) {
      log("warn", "email webhook missing recipient", { type: event.type });
      return res.status(200).json({ received: true });
    }

    const bounceType =
      type === "BOUNCED"
        ? data.bounce?.type?.trim().toLowerCase() === "transient"
          ? "Transient"
          : "Permanent"
        : null;

    // Idempotency (#498): Resend retries a delivery with the same svix-id, and
    // one delivery can fan out to several rows, so the unique key is
    // per-recipient. A retry skips rows that already exist and still records
    // any recipient a previous attempt failed before reaching.
    for (const recipient of recipients) {
      try {
        await prisma.emailEvent.create({
          data: {
            recipient,
            subject: data.subject || "",
            type,
            providerMessageId: data.email_id,
            svixId: `${svixId}:${recipient}`,
            errorDetail: data.bounce?.message,
            ...(bounceType !== null ? { bounceType } : {}),
          },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          continue;
        }
        throw err;
      }
    }

    if (type === "BOUNCED" || type === "COMPLAINED") {
      for (const recipient of recipients) {
        log("warn", "email delivery failure reported by provider", {
          to: recipient,
          type,
          providerMessageId: data.email_id,
          error: data.bounce?.message,
        });
      }
    }

    return res.status(200).json({ received: true });
  })
);

export default router;
