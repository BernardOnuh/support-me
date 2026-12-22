import request from "supertest";
import * as jwt from "jsonwebtoken";
import prisma from "../prisma";
import accountRouter, { deleteRateLimiter, exportRateLimiter } from "../routes/account";
import { appWith, createCreator, createSupporter, newWallet, resetDatabase } from "./helpers";

const app = appWith("/api/account", accountRouter);
let creator: Awaited<ReturnType<typeof createCreator>>;
let supporter: Awaited<ReturnType<typeof createSupporter>>;

beforeEach(async () => {
  await resetDatabase();
  exportRateLimiter.clear();
  deleteRateLimiter.clear();
  creator = await createCreator("account-creator");
  supporter = await createSupporter();
});

afterAll(async () => {
  exportRateLimiter.stopSweeping();
  deleteRateLimiter.stopSweeping();
  await prisma.$disconnect();
});

async function seedActivity() {
  await prisma.creator.update({
    where: { id: creator.creatorId },
    data: { displayName: "Name", bio: "Bio", avatarUrl: "https://example.test/a.png", socialLinks: { x: "me" } },
  });
  await prisma.donation.createMany({
    data: [
      { creatorId: creator.creatorId, senderAddress: supporter.wallet, amount: 5, message: "from supporter", transactionHash: "t1" },
      { creatorId: creator.creatorId, senderAddress: newWallet(), amount: 7, message: "from stranger", transactionHash: "t2" },
    ],
  });
  await prisma.subscription.create({
    data: { creatorId: creator.creatorId, supporterAddress: supporter.wallet, token: "XLM", amount: 1,
      intervalSecs: 60, onChainId: 1, nextChargeAt: new Date() },
  });
  await prisma.withdrawal.create({ data: { creatorId: creator.creatorId, amountIn: 3, anchorTxId: "w1" } });
}

describe("GET /api/account/export", () => {
  it("streams the caller's own data as valid JSON from real rows, across more than one batch", async () => {
    await seedActivity();
    // More rows than one BATCH_SIZE (500) page to exercise cursor pagination.
    await prisma.donation.createMany({
      data: Array.from({ length: 520 }, (_, i) => ({
        creatorId: creator.creatorId, senderAddress: newWallet(), amount: 1, transactionHash: `bulk-${i}`,
      })),
    });
    const res = await request(app).get("/api/account/export").set(creator.auth);
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toMatch(/attachment; filename="supportme-export-/);
    expect(res.body.user).toMatchObject({ id: creator.userId, walletAddress: creator.wallet });
    expect(res.body.creator.username).toBe("account-creator");
    expect(res.body.donations.received).toHaveLength(522);
    expect(new Set(res.body.donations.received.map((d: { id: number }) => d.id)).size).toBe(522);
    expect(res.body.subscriptions.asCreator).toHaveLength(1);
    expect(res.body.withdrawals).toHaveLength(1);
  });

  it("exports a supporter's sent donations and subscriptions but nothing belonging to others", async () => {
    await seedActivity();
    const res = await request(app).get("/api/account/export").set(supporter.auth);
    expect(res.status).toBe(200);
    expect(res.body.creator).toBeNull();
    expect(res.body.donations.sent.map((d: { transactionHash: string }) => d.transactionHash)).toEqual(["t1"]);
    expect(res.body.donations.received).toEqual([]);
    expect(res.body.subscriptions.asSupporter).toHaveLength(1);
    expect(res.body.withdrawals).toEqual([]);
  });

  it("rate-limits to five exports per user per window", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await request(app).get("/api/account/export").set(supporter.auth)).status).toBe(200);
    }
    const limited = await request(app).get("/api/account/export").set(supporter.auth);
    expect(limited.status).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
  });
});

describe("POST /api/account/delete", () => {
  it("anonymizes personal data, keeps on-chain records and locks the session out", async () => {
    await seedActivity();
    const res = await request(app).post("/api/account/delete").set(creator.auth).send({ confirm: "DELETE" });
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: creator.userId } });
    expect(user.email).toBeNull();
    expect(user.deletedAt).not.toBeNull();
    expect(user.walletAddress).toBe(creator.wallet);

    const profile = await prisma.creator.findUniqueOrThrow({ where: { id: creator.creatorId } });
    expect(profile).toMatchObject({ displayName: null, bio: null, avatarUrl: null, username: "account-creator" });
    expect(profile.socialLinks).toBeNull();
    expect(await prisma.donation.count()).toBe(2);
    expect(await prisma.withdrawal.count()).toBe(1);

    expect((await request(app).get("/api/account/export").set(creator.auth)).status).toBe(401);
  });

  it("clears memos the holder sent and deactivates their subscriptions, leaving others' memos", async () => {
    await seedActivity();
    await request(app).post("/api/account/delete").set(supporter.auth).send({ confirm: "DELETE" }).expect(200);
    const donations = await prisma.donation.findMany({ orderBy: { transactionHash: "asc" } });
    expect(donations.map((d) => d.message)).toEqual([null, "from stranger"]);
    const sub = await prisma.subscription.findFirstOrThrow();
    expect(sub.active).toBe(false);
    expect(sub.supporterAddress).toBe(supporter.wallet);
  });

  it("removes OAuth identities and magic-link tokens by user id and by e-mail", async () => {
    await prisma.oAuthIdentity.create({ data: { userId: creator.userId, provider: "twitter", providerAccountId: "123" } });
    const expiresAt = new Date(Date.now() + 60_000);
    await prisma.magicLinkToken.create({
      data: { email: "account-creator@example.test", tokenHash: "h1", expiresAt, userId: creator.userId },
    });
    await prisma.magicLinkToken.create({ data: { email: "account-creator@example.test", tokenHash: "h2", expiresAt } });
    await request(app).post("/api/account/delete").set(creator.auth).send({ confirm: "DELETE" }).expect(200);
    expect(await prisma.oAuthIdentity.count()).toBe(0);
    expect(await prisma.magicLinkToken.count()).toBe(0);
  });

  it("requires recent authentication and the confirmation phrase", async () => {
    const stale = jwt.sign(
      { id: supporter.userId, walletAddress: supporter.wallet, iat: Math.floor(Date.now() / 1000) - 3600 },
      process.env.JWT_SECRET!,
      { algorithm: "HS256", issuer: "support-me", audience: "support-me-api" }
    );
    const old = await request(app).post("/api/account/delete").set({ Authorization: `Bearer ${stale}` }).send({ confirm: "DELETE" });
    expect(old.status).toBe(401);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: supporter.userId } })).deletedAt).toBeNull();
    expect((await request(app).post("/api/account/delete").set(supporter.auth).send({ confirm: "nope" })).status).toBe(400);
  });
});

describe("cascade and restrict rules behind account removal", () => {
  it("cascades a hard user delete to OAuth identities and magic-link tokens", async () => {
    await prisma.oAuthIdentity.create({ data: { userId: supporter.userId, provider: "twitter", providerAccountId: "9" } });
    await prisma.magicLinkToken.create({
      data: { email: "x@example.test", tokenHash: "h", expiresAt: new Date(Date.now() + 60_000), userId: supporter.userId },
    });
    await prisma.user.delete({ where: { id: supporter.userId } });
    expect(await prisma.oAuthIdentity.count()).toBe(0);
    expect(await prisma.magicLinkToken.count()).toBe(0);
  });

  it("refuses a hard delete of a user whose creator still owns donations (real P2003), which is why deletion is soft", async () => {
    await seedActivity();
    await expect(prisma.user.delete({ where: { id: creator.userId } })).rejects.toMatchObject({ code: "P2003" });
    expect(await prisma.creator.count()).toBe(1);
  });

  it("cascades a donation delete to its idempotency key", async () => {
    const donation = await prisma.donation.create({
      data: { creatorId: creator.creatorId, senderAddress: supporter.wallet, amount: 1, transactionHash: "k" },
    });
    await prisma.donationIdempotencyKey.create({
      data: { key: "k1", donationId: donation.id, expiresAt: new Date(Date.now() + 1000) },
    });
    await prisma.donation.delete({ where: { id: donation.id } });
    expect(await prisma.donationIdempotencyKey.count()).toBe(0);
  });
});
