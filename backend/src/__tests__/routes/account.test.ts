jest.mock("../../prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    creator: {
      update: jest.fn(),
    },
    donation: {
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    subscription: {
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    withdrawal: {
      findMany: jest.fn(),
    },
    magicLinkToken: {
      deleteMany: jest.fn(),
    },
    oAuthIdentity: {
      deleteMany: jest.fn(),
    },
    $transaction: jest.fn(),
  },
}));

import { createHash } from "crypto";
import * as jwt from "jsonwebtoken";
import { Keypair } from "@stellar/stellar-sdk";
import request from "supertest";
import { Prisma } from "@prisma/client";
import { EventEmitter } from "events";
import type { Request, Response } from "express";
import app from "../../app";
import prisma from "../../prisma";
import { getJwtSecret } from "../../config";
import { JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from "../../lib/tokens";
import { clearDeletedAtCache, generateToken } from "../../middleware/auth";
import { challenges } from "../../routes/auth";
import {
  ACCOUNT_DELETE_REAUTH_WINDOW_SECONDS,
  BATCH_SIZE,
  deleteRateLimiter,
  exportRateLimiter,
  streamBatchedArray,
} from "../../routes/account";

const mockedPrisma = prisma as unknown as {
  user: { findUnique: jest.Mock; update: jest.Mock };
  creator: { update: jest.Mock };
  donation: { findMany: jest.Mock; updateMany: jest.Mock };
  subscription: { findMany: jest.Mock; updateMany: jest.Mock };
  withdrawal: { findMany: jest.Mock };
  magicLinkToken: { deleteMany: jest.Mock };
  oAuthIdentity: { deleteMany: jest.Mock };
  $transaction: jest.Mock;
};

const token = generateToken(1, "GACCOUNTUSERADDRESS");

function createOldToken(userId: number, walletAddress: string | null): string {
  const oldIat = Math.floor(Date.now() / 1000) - ACCOUNT_DELETE_REAUTH_WINDOW_SECONDS - 60;
  return jwt.sign({ id: userId, walletAddress, iat: oldIat }, getJwtSecret(), {
    algorithm: JWT_ALGORITHM,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    expiresIn: "7d",
  });
}

function signChallenge(keypair: Keypair, message: string): string {
  const payload = Buffer.concat([
    Buffer.from("Stellar Signed Message:\n", "utf-8"),
    Buffer.from(message, "utf-8"),
  ]);
  const hash = createHash("sha256").update(payload).digest();
  return keypair.sign(hash).toString("base64");
}

beforeEach(() => {
  clearDeletedAtCache();
  exportRateLimiter.clear();
  deleteRateLimiter.clear();
  challenges.clear();
  mockedPrisma.$transaction.mockImplementation((operations: Promise<unknown>[]) =>
    Promise.all(operations)
  );
  mockedPrisma.donation.findMany.mockResolvedValue([]);
  mockedPrisma.subscription.findMany.mockResolvedValue([]);
  mockedPrisma.withdrawal.findMany.mockResolvedValue([]);
  mockedPrisma.donation.updateMany.mockResolvedValue({ count: 0 });
  mockedPrisma.subscription.updateMany.mockResolvedValue({ count: 0 });
  mockedPrisma.creator.update.mockResolvedValue({});
  mockedPrisma.magicLinkToken.deleteMany.mockResolvedValue({ count: 0 });
  mockedPrisma.oAuthIdentity.deleteMany.mockResolvedValue({ count: 0 });
  mockedPrisma.user.update.mockResolvedValue({
    id: 1,
    walletAddress: "GACCOUNTUSERADDRESS",
    email: null,
    deletedAt: new Date("2026-09-24T00:00:00.000Z"),
  });
});

describe("GET /api/account/export", () => {
  it("rejects requests without an auth token", async () => {
    const res = await request(app).get("/api/account/export");
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("UNAUTHORIZED");
  });

  it("returns the caller's data as a downloadable JSON file", async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 1,
      walletAddress: "GACCOUNTUSERADDRESS",
      email: "a@b.c",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-02T00:00:00.000Z"),
      deletedAt: null,
      creator: null,
    });
    const sent = [
      { id: 9, senderAddress: "GACCOUNTUSERADDRESS", amount: 5, currency: "XLM", message: "hi" },
    ];
    mockedPrisma.donation.findMany.mockResolvedValue(sent);

    const res = await request(app)
      .get("/api/account/export")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toMatch(
      /attachment; filename="supportme-export-\d{4}-\d{2}-\d{2}\.json"/
    );
    expect(res.body.user.walletAddress).toBe("GACCOUNTUSERADDRESS");
    expect(res.body.donations.sent).toEqual(sent);
    expect(res.body.donations.received).toEqual([]);
    expect(res.body.subscriptions.asSupporter).toEqual([]);
    expect(res.body.creator).toBeNull();
    expect(typeof res.body.exportedAt).toBe("string");
  });

  it("includes creator-scoped history when the caller has a profile", async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 1,
      walletAddress: "GACCOUNTUSERADDRESS",
      email: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      creator: { id: 4, userId: 1, username: "alice", walletAddress: "GACCOUNTUSERADDRESS" },
    });
    const received = [{ id: 3, creatorId: 4, senderAddress: "GOTHER", amount: 10 }];
    const withdrawals = [{ id: 2, creatorId: 4, anchorTxId: "anchor-1" }];
    mockedPrisma.donation.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(received);
    mockedPrisma.withdrawal.findMany.mockResolvedValue(withdrawals);

    const res = await request(app)
      .get("/api/account/export")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.creator.username).toBe("alice");
    expect(res.body.donations.received).toEqual(received);
    expect(res.body.withdrawals).toEqual(withdrawals);
  });

  it("rate limits the export endpoint per user (#369)", async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 1,
      walletAddress: "GACCOUNTUSERADDRESS",
      email: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      creator: null,
    });

    // 5 requests allowed
    for (let i = 0; i < 5; i++) {
      const res = await request(app)
        .get("/api/account/export")
        .set("Authorization", `Bearer ${token}`);
      expect(res.status).toBe(200);
    }

    // 6th request is rate-limited
    const limitedRes = await request(app)
      .get("/api/account/export")
      .set("Authorization", `Bearer ${token}`);
    expect(limitedRes.status).toBe(429);
    expect(limitedRes.body.code).toBe("TOO_MANY_REQUESTS");
    expect(limitedRes.headers["retry-after"]).toBeDefined();
  });

  it("pages through large datasets using cursor-based batches (#369)", async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 1,
      walletAddress: "GACCOUNTUSERADDRESS",
      email: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      creator: null,
    });

    // Simulate batch 1 of size BATCH_SIZE and batch 2 of size 1
    const batch1 = Array.from({ length: BATCH_SIZE }, (_, i) => ({
      id: 1000 - i,
      senderAddress: "GACCOUNTUSERADDRESS",
      amount: 1,
    }));
    const batch2 = [{ id: 1000 - BATCH_SIZE, senderAddress: "GACCOUNTUSERADDRESS", amount: 2 }];

    mockedPrisma.donation.findMany
      .mockResolvedValueOnce(batch1)
      .mockResolvedValueOnce(batch2);

    const res = await request(app)
      .get("/api/account/export")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(mockedPrisma.donation.findMany).toHaveBeenCalledTimes(2);
    // Verify second call used cursor from end of first batch
    expect(mockedPrisma.donation.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cursor: { id: batch1[batch1.length - 1].id },
        skip: 1,
        take: BATCH_SIZE,
      })
    );
    expect(res.body.donations.sent).toHaveLength(BATCH_SIZE + 1);
  });

  it("aborts the export when a mid-stream query fails", async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 1,
      walletAddress: "GACCOUNTUSERADDRESS",
      email: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      creator: null,
    });
    mockedPrisma.donation.findMany
      .mockResolvedValueOnce(
        Array.from({ length: BATCH_SIZE }, (_, i) => ({
          id: BATCH_SIZE - i,
          senderAddress: "GACCOUNTUSERADDRESS",
          amount: 5,
        }))
      )
      .mockRejectedValueOnce(new Error("database unavailable"));

    let response: request.Response | undefined;
    let requestError: unknown;
    try {
      response = await request(app)
        .get("/api/account/export")
        .set("Authorization", `Bearer ${token}`);
    } catch (error) {
      requestError = error;
    }

    expect(requestError || response).toBeDefined();
    if (response) {
      expect(() => JSON.parse(response.text)).toThrow();
    }
    expect(mockedPrisma.donation.findMany).toHaveBeenCalled();
  });

  it("stops batch queries when the request closes", async () => {
    const req = Object.assign(new EventEmitter(), { aborted: false }) as unknown as Request;
    const res = Object.assign(new EventEmitter(), {
      closed: false,
      destroyed: false,
      write: jest.fn(() => false),
    }) as unknown as Response;
    const fetchBatch = jest.fn().mockResolvedValue([{ id: 1 }]);

    const streaming = streamBatchedArray(res, fetchBatch, 1, req);
    req.emit("close");

    await expect(streaming).resolves.toBe(false);
    expect(fetchBatch).toHaveBeenCalledTimes(1);
  });

  it("waits for drain before continuing batches", async () => {
    const req = Object.assign(new EventEmitter(), { aborted: false }) as unknown as Request;
    const res = Object.assign(new EventEmitter(), {
      closed: false,
      destroyed: false,
      write: jest.fn(() => false),
    }) as unknown as Response;
    const fetchBatch = jest
      .fn()
      .mockResolvedValueOnce([{ id: 2 }])
      .mockResolvedValueOnce([]);

    const streaming = streamBatchedArray(res, fetchBatch, 1, req);
    await new Promise((resolve) => setImmediate(resolve));
    res.emit("drain");
    await new Promise((resolve) => setImmediate(resolve));
    res.emit("drain");

    await expect(streaming).resolves.toBe(true);
    expect(fetchBatch).toHaveBeenCalledTimes(2);
  });
});

describe("POST /api/account/delete", () => {
  it("rejects requests without an auth token", async () => {
    const res = await request(app)
      .post("/api/account/delete")
      .send({ confirm: "DELETE" });
    expect(res.status).toBe(401);
  });

  it("rejects a missing or incorrect confirmation word", async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 1,
      walletAddress: "GACCOUNTUSERADDRESS",
      deletedAt: null,
      creator: null,
    });

    const missing = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${token}`)
      .send({});
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe("VALIDATION_ERROR");

    const wrong = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${token}`)
      .send({ confirm: "delete" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe("VALIDATION_ERROR");
    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("anonymizes personal data while preserving on-chain referenced records", async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 1,
      walletAddress: "GACCOUNTUSERADDRESS",
      email: "a@b.c",
      deletedAt: null,
      creator: { id: 4, userId: 1, username: "alice" },
    });
    mockedPrisma.user.update.mockResolvedValue({
      id: 1,
      deletedAt: new Date("2026-09-24T00:00:00.000Z"),
    });

    const res = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${token}`)
      .send({ confirm: "DELETE" });

    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
    expect(res.body.deletedAt).toBe("2026-09-24T00:00:00.000Z");
    expect(res.body.preserved).toEqual(
      expect.arrayContaining(["walletAddress", "onChainDonationRecords", "onChainSubscriptionRecords"])
    );

    expect(mockedPrisma.user.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { email: null, deletedAt: expect.any(Date) },
    });
    expect(mockedPrisma.oAuthIdentity.deleteMany).toHaveBeenCalledWith({
      where: { userId: 1 },
    });
    expect(mockedPrisma.magicLinkToken.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ userId: 1 }, { email: "a@b.c" }] },
    });
    expect(mockedPrisma.donation.updateMany).toHaveBeenCalledWith({
      where: { senderAddress: "GACCOUNTUSERADDRESS", message: { not: null } },
      data: { message: null },
    });
    expect(mockedPrisma.subscription.updateMany).toHaveBeenCalledWith({
      where: { supporterAddress: "GACCOUNTUSERADDRESS", active: true },
      data: { active: false },
    });
    expect(mockedPrisma.creator.update).toHaveBeenCalledWith({
      where: { id: 4 },
      data: {
        displayName: null,
        bio: null,
        avatarUrl: null,
        socialLinks: Prisma.DbNull,
      },
    });
    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("skips creator anonymization when the caller has no profile", async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 1,
      walletAddress: "GACCOUNTUSERADDRESS",
      deletedAt: null,
      creator: null,
    });

    const res = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${token}`)
      .send({ confirm: "DELETE" });

    expect(res.status).toBe(200);
    expect(mockedPrisma.creator.update).not.toHaveBeenCalled();
  });

  it("is idempotent when the account was already deleted", async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 1,
      walletAddress: "GACCOUNTUSERADDRESS",
      deletedAt: new Date("2026-09-01T00:00:00.000Z"),
      creator: null,
    });

    const res = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${token}`)
      .send({ confirm: "DELETE" });

    expect(res.status).toBe(200);
    expect(res.body.alreadyDeleted).toBe(true);
    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockedPrisma.user.update).not.toHaveBeenCalled();
  });

  it("rejects deletion with only an old token (#675)", async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 1,
      walletAddress: "GACCOUNTUSERADDRESS",
      deletedAt: null,
      creator: null,
    });

    const oldToken = createOldToken(1, "GACCOUNTUSERADDRESS");
    const res = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${oldToken}`)
      .send({ confirm: "DELETE" });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("REAUTH_REQUIRED");
    expect(res.body.error).toMatch(/recent authentication/i);
    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects deletion when the token has no iat timestamp (#675)", async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 1,
      walletAddress: "GACCOUNTUSERADDRESS",
      deletedAt: null,
      creator: null,
    });

    const tokenWithoutIat = jwt.sign(
      { id: 1, walletAddress: "GACCOUNTUSERADDRESS" },
      getJwtSecret(),
      {
        algorithm: JWT_ALGORITHM,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        noTimestamp: true,
        expiresIn: "7d",
      }
    );

    const res = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${tokenWithoutIat}`)
      .send({ confirm: "DELETE" });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("REAUTH_REQUIRED");
    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("allows deletion with an old token when a fresh wallet challenge signature is supplied (#675)", async () => {
    const keypair = Keypair.random();
    const walletAddress = keypair.publicKey();
    const challengeId = "delete-reauth-challenge-1";
    const message = `Sign in to SupportMe\n\nAddress: ${walletAddress}\nChallenge ID: ${challengeId}`;
    challenges.set(walletAddress, {
      id: challengeId,
      walletAddress,
      message,
      expiresAt: Date.now() + 60_000,
    });

    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 2,
      walletAddress,
      email: "wallet@example.com",
      deletedAt: null,
      creator: null,
    });
    mockedPrisma.user.update.mockResolvedValue({
      id: 2,
      deletedAt: new Date("2026-09-24T00:00:00.000Z"),
    });

    const oldToken = createOldToken(2, walletAddress);
    const signedMessage = signChallenge(keypair, message);

    const res = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${oldToken}`)
      .send({ confirm: "DELETE", challengeId, signedMessage });

    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1);

    // Challenge is single-use: replaying the same signature fails.
    const replay = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${oldToken}`)
      .send({ confirm: "DELETE", challengeId, signedMessage });

    expect(replay.status).toBe(401);
    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("rejects deletion with an old token and an invalid wallet signature (#675)", async () => {
    const keypair = Keypair.random();
    const otherKeypair = Keypair.random();
    const walletAddress = keypair.publicKey();
    const challengeId = "delete-reauth-challenge-bad";
    const message = `Sign in to SupportMe\n\nAddress: ${walletAddress}\nChallenge ID: ${challengeId}`;
    challenges.set(walletAddress, {
      id: challengeId,
      walletAddress,
      message,
      expiresAt: Date.now() + 60_000,
    });

    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 3,
      walletAddress,
      deletedAt: null,
      creator: null,
    });

    const oldToken = createOldToken(3, walletAddress);
    const badSignature = signChallenge(otherKeypair, message);

    const res = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${oldToken}`)
      .send({ confirm: "DELETE", challengeId, signedMessage: badSignature });

    expect(res.status).toBe(401);
    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects wallet signature re-auth for a non-wallet account (#675)", async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 4,
      walletAddress: null,
      email: "magic@example.com",
      deletedAt: null,
      creator: null,
    });

    const oldToken = createOldToken(4, null);
    const res = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${oldToken}`)
      .send({ confirm: "DELETE", signedMessage: "AAAA" });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("REAUTH_REQUIRED");
    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("rate limits account deletion per user and returns Retry-After (#675)", async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 1,
      walletAddress: "GACCOUNTUSERADDRESS",
      deletedAt: null,
      creator: null,
    });

    const oldToken = createOldToken(1, "GACCOUNTUSERADDRESS");

    // 5 attempts allowed (even when rejected for re-auth, each attempt counts)
    for (let i = 0; i < 5; i++) {
      const res = await request(app)
        .post("/api/account/delete")
        .set("Authorization", `Bearer ${oldToken}`)
        .send({ confirm: "DELETE" });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("REAUTH_REQUIRED");
    }

    // 6th attempt is rate-limited with Retry-After
    const limitedRes = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${token}`)
      .send({ confirm: "DELETE" });

    expect(limitedRes.status).toBe(429);
    expect(limitedRes.body.code).toBe("TOO_MANY_REQUESTS");
    expect(Number(limitedRes.headers["retry-after"])).toBeGreaterThan(0);
    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();

    // Another user is unaffected by user 1's rate limit.
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 5,
      walletAddress: "GOTHERUSERADDRESS",
      deletedAt: null,
      creator: null,
    });
    const otherUserToken = generateToken(5, "GOTHERUSERADDRESS");
    const otherRes = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${otherUserToken}`)
      .send({ confirm: "DELETE" });

    expect(otherRes.status).toBe(200);
  });

  it("immediately invalidates the soft-delete cache and clears auth cookie after deletion (#666)", async () => {
    const userId = 42;
    const userToken = generateToken(userId, "GDELETEDUSERADDRESS");

    // 1. Seed authMiddleware's 30s deletedAtCache with `null` via an authenticated request.
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: userId,
      walletAddress: "GDELETEDUSERADDRESS",
      email: "user@example.com",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      deletedAt: null,
      creator: null,
    });

    const exportBefore = await request(app)
      .get("/api/account/export")
      .set("Authorization", `Bearer ${userToken}`);
    expect(exportBefore.status).toBe(200);

    // 2. Delete the account.
    const deletedAt = new Date("2026-09-24T00:00:00.000Z");
    mockedPrisma.user.update.mockResolvedValue({
      id: userId,
      walletAddress: "GDELETEDUSERADDRESS",
      email: null,
      deletedAt,
    });

    const deleteRes = await request(app)
      .post("/api/account/delete")
      .set("Authorization", `Bearer ${userToken}`)
      .send({ confirm: "DELETE" });

    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.deleted).toBe(true);
    const setCookie = deleteRes.headers["set-cookie"] as unknown as
      | string[]
      | undefined;
    expect(setCookie?.some((c) => c.startsWith("token=;"))).toBe(true);

    // 3. Subsequent request with the same old token must be rejected with 401 immediately.
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: userId,
      walletAddress: "GDELETEDUSERADDRESS",
      deletedAt,
      creator: null,
    });

    const exportAfter = await request(app)
      .get("/api/account/export")
      .set("Authorization", `Bearer ${userToken}`);
    expect(exportAfter.status).toBe(401);
    expect(exportAfter.body.code).toBe("UNAUTHORIZED");
  });
});
