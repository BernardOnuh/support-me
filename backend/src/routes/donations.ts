import { Router } from "express";
import { Donation, Prisma } from "@prisma/client";
import prisma from "../prisma";
import { asyncHandler } from "../middleware/asyncHandler";
import { validate } from "../middleware/validate";
import {
  createDonationSchema,
  donationTxHashParamSchema,
  listDonationsQuerySchema,
} from "../schemas/donations";
import {
  BadRequestError,
  NotFoundError,
  UnprocessableEntityError,
} from "../errors/AppError";
import { RateLimiter } from "../services/rateLimiter";
import { clientIp, rateLimit } from "../middleware/rateLimit";
import { getRateLimitConfig } from "../config";
import { hashDonationRequest } from "../lib/idempotency";
import { assertCreatorAcceptsCurrency } from "../services/creatorCurrency";

const router = Router();
const rateLimits = getRateLimitConfig();
const IDEMPOTENCY_MISMATCH_MESSAGE =
  "Idempotency-Key was reused with a different request body";

// Donation creation does at least one database query per request, so it is
// limited per IP and per sender wallet before any of that work happens.
//
// Each limiter self-sweeps idle keys (#271); see routes/auth.ts for why.
export const donationIpLimiter = new RateLimiter(
  rateLimits.donation.ipMax,
  rateLimits.donation.windowMs
);
donationIpLimiter.startSweeping();
export const donationSenderLimiter = new RateLimiter(
  rateLimits.donation.accountMax,
  rateLimits.donation.windowMs
);
donationSenderLimiter.startSweeping();

router.get(
  "/",
  validate({ query: listDonationsQuerySchema }),
  asyncHandler(async (req, res) => {
    const { creatorUsername, page, limit } = req.query as unknown as {
      creatorUsername?: string;
      page: number;
      limit: number;
    };
    const where = {
      ...(creatorUsername ? { creator: { username: creatorUsername } } : {}),
      verified: true,
    };

    const [items, total] = await Promise.all([
      prisma.donation.findMany({
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        where,
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.donation.count({ where }),
    ]);

    const responseItems = items.map((item) => {
      const eventId =
        item.rpcEventId ||
        item.onChainEventId ||
        (item.transactionHash ? `${item.transactionHash}:0:0` : undefined);
      return eventId ? { ...item, eventId } : item;
    });

    return res.json({
      items: responseItems,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  })
);

// Public lookup used by the receipt page (#448). Only donations the on-chain
// listener has corroborated are returned, so a URL cannot turn a client
// report — or a tampered query string — into a "verified" receipt. The
// sender address is deliberately omitted: a receipt identifies the donation
// and its creator, not the supporter's wallet.
router.get(
  "/:transactionHash",
  validate({ params: donationTxHashParamSchema }),
  asyncHandler(async (req, res) => {
    const { transactionHash } = req.params;

    const donation = await prisma.donation.findFirst({
      where: { transactionHash, verified: true },
      orderBy: { id: "asc" },
      select: {
        transactionHash: true,
        amount: true,
        currency: true,
        message: true,
        createdAt: true,
        verified: true,
        creator: {
          select: { username: true, displayName: true, avatarUrl: true },
        },
      },
    });

    if (!donation) throw new NotFoundError("Donation not found");

    return res.json({
      ...donation,
      amount: donation.amount.toString(),
    });
  })
);

router.post(
  "/",
  rateLimit(donationIpLimiter, clientIp, "donation"),
  validate({ body: createDonationSchema }),
  rateLimit(donationSenderLimiter, (req) => req.body.senderAddress, "donation"),
  asyncHandler(async (req, res) => {
    const idempotencyKey = req.header("Idempotency-Key")?.trim();
    if (!idempotencyKey) throw new BadRequestError("Idempotency-Key header is required");

    const {
      creatorUsername,
      senderAddress,
      amount,
      currency,
      message,
      transactionHash,
    } = req.body;
    const requestHash = hashDonationRequest({
      creatorUsername,
      senderAddress,
      amount,
      currency,
      transactionHash,
    });
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    // A browser donation transaction currently contains one DonatedEvent, so
    // the client-facing report uses the canonical operation/event indices 0.
    // The Soroban listener owns the authoritative index and can reconcile the
    // row using its RPC-provided event identity.
    const operationIndex = 0;
    const eventIndex = 0;
    const onChainEventId = `${transactionHash}:${operationIndex}:${eventIndex}`;
    // Client reports are never trusted as verified (issue #258): only the
    // server-side verification paths (the event listener / subscription
    // executor) may set verified: true. A reported donation is stored
    // provisional and excluded from verified-only aggregates until it is
    // corroborated on-chain. Goal progress and email notifications are
    // applied by reconcileDonation in services/sorobanEventListener.ts
    // after that verification, never from this client report.

    const record = async (client: Prisma.TransactionClient): Promise<Donation> => {
      // Cap per-request cleanup to a small batch size to avoid unbounded write load/lock contention
      const expiredKeys = await client.donationIdempotencyKey.findMany({
        where: { expiresAt: { lt: new Date() } },
        select: { key: true },
        take: 10,
      });
      if (expiredKeys.length > 0) {
        await client.donationIdempotencyKey.deleteMany({
          where: { key: { in: expiredKeys.map((k) => k.key) } },
        });
      }
      const existing = await client.donationIdempotencyKey.findUnique({
        where: { key: idempotencyKey },
        include: { donation: true },
      });
      if (existing && existing.expiresAt > new Date()) {
        // A key may only replay the request that created it. Returning the
        // stored donation for a different body would hide a real donation
        // from history and goal progress (#391).
        if (existing.requestHash !== requestHash) {
          throw new UnprocessableEntityError(IDEMPOTENCY_MISMATCH_MESSAGE);
        }
        return existing.donation;
      }
      if (existing) await client.donationIdempotencyKey.delete({ where: { key: idempotencyKey } });

      const creator = await client.creator.findUnique({ where: { username: creatorUsername } });
      if (!creator) throw new NotFoundError("Creator not found");
      assertCreatorAcceptsCurrency(creator, currency);

      const donation = await client.donation.upsert({
        where: {
          transactionHash_operationIndex_eventIndex: {
            transactionHash,
            operationIndex,
            eventIndex,
          },
        },
        update: {},
        create: {
          creatorId: creator.id,
          senderAddress,
          amount,
          currency,
          message,
          transactionHash,
          onChainEventId,
          operationIndex,
          eventIndex,
          verified: false,
          currencyAccepted: true,
        },
      });
      await client.donationIdempotencyKey.create({
        data: {
          key: idempotencyKey,
          donationId: donation.id,
          expiresAt,
          requestHash,
        },
      });
      return donation;
    };

    let donation: Donation;
    try {
      donation = await prisma.$transaction(record);
    } catch (error) {
      // A concurrent retry can win the unique key constraint after both
      // transactions read the key as absent. Return that winner's donation.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const existing = await prisma.donationIdempotencyKey.findUnique({
          where: { key: idempotencyKey },
          include: { donation: true },
        });
        if (existing && existing.expiresAt > new Date()) {
          if (existing.requestHash !== requestHash) {
            throw new UnprocessableEntityError(IDEMPOTENCY_MISMATCH_MESSAGE);
          }
          donation = existing.donation;
        } else {
          // The event listener may have won the unique on-chain identity race
          // while this request was being processed. Its row is the canonical
          // result, so return it rather than surfacing a spurious 500.
          const onChainDonation = await prisma.donation.findUnique({
            where: {
              transactionHash_operationIndex_eventIndex: {
                transactionHash,
                operationIndex,
                eventIndex,
              },
            },
          });
          if (!onChainDonation) throw error;
          donation = onChainDonation;
        }
      } else {
        throw error;
      }
    }

    return res.status(201).json(donation);
  })
);

export default router;
