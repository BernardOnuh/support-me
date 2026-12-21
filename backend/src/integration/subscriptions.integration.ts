import request from "supertest";
import prisma from "../prisma";
import subscriptionsRouter from "../routes/subscriptions";
import { appWith, createCreator, createSupporter, resetDatabase } from "./helpers";

const app = appWith("/api/subscriptions", subscriptionsRouter);
let creator: Awaited<ReturnType<typeof createCreator>>;
let supporter: Awaited<ReturnType<typeof createSupporter>>;

beforeEach(async () => {
  await resetDatabase();
  creator = await createCreator("sub-creator");
  supporter = await createSupporter();
});

afterAll(async () => {
  await prisma.$disconnect();
});

function subscribe(onChainId: number, overrides: Record<string, unknown> = {}, auth = supporter.auth) {
  return request(app)
    .post("/api/subscriptions")
    .set(auth)
    .send({
      creatorUsername: creator.username,
      supporterAddress: supporter.wallet,
      token: "XLM",
      amount: 5,
      intervalSecs: 3600,
      onChainId,
      ...overrides,
    });
}

function rawSubscription(creatorId: number, onChainId: number) {
  return prisma.subscription.create({
    data: { creatorId, supporterAddress: supporter.wallet, token: "XLM", amount: 1,
      intervalSecs: 60, onChainId, nextChargeAt: new Date() },
  });
}

describe("subscriptions against Postgres", () => {
  it("records a subscription with an exact decimal amount and a future nextChargeAt", async () => {
    const before = Date.now();
    const res = await subscribe(1, { amount: "0.1234567" });
    expect(res.status).toBe(201);
    const row = await prisma.subscription.findUniqueOrThrow({ where: { onChainId: 1 } });
    expect(row.amount.toString()).toBe("0.1234567");
    expect(row.active).toBe(true);
    expect(row.nextChargeAt.getTime()).toBeGreaterThanOrEqual(before + 3_600_000);
  });

  it("is idempotent on onChainId: a replay returns the stored row with 200", async () => {
    const first = await subscribe(7);
    const replay = await subscribe(7);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    expect(await prisma.subscription.count()).toBe(1);
  });

  it("never stores two rows for one onChainId when reported concurrently", async () => {
    const responses = await Promise.all(Array.from({ length: 8 }, () => subscribe(42)));
    expect(await prisma.subscription.count()).toBe(1);
    // Every caller gets a success (the losers see the winner's row), never a 4xx/5xx.
    for (const res of responses) expect([200, 201]).toContain(res.status);
    expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
  });

  it("rejects an onChainId reuse across creators at the database (real P2002)", async () => {
    const other = await createCreator("other-creator");
    await rawSubscription(creator.creatorId, 99);
    await expect(rawSubscription(other.creatorId, 99)).rejects.toMatchObject({
      code: "P2002",
      meta: { target: ["onChainId"] },
    });
  });

  it("rejects a subscription for a creator id that does not exist (real P2003)", async () => {
    await expect(rawSubscription(987654, 5)).rejects.toMatchObject({ code: "P2003" });
  });

  it("restricts deleting a creator who still has subscriptions (real P2003)", async () => {
    await subscribe(11);
    await expect(prisma.creator.delete({ where: { id: creator.creatorId } })).rejects.toMatchObject({ code: "P2003" });
    expect(await prisma.subscription.count()).toBe(1);
  });

  it("refuses to record a subscription for someone else's wallet, an unknown creator or a refused asset", async () => {
    const stranger = await createSupporter();
    expect((await subscribe(1, {}, stranger.auth)).status).toBe(403);
    expect((await subscribe(2, { creatorUsername: "nobody" })).status).toBe(404);
    expect((await subscribe(3, { token: "USDT" })).status).toBe(400); // creator does not accept USDT by default
    expect(await prisma.subscription.count()).toBe(0);
  });

  it("lets only the supporter cancel, flipping active in the database", async () => {
    const created = await subscribe(21);
    const stranger = await createSupporter();
    const denied = await request(app).post(`/api/subscriptions/${created.body.id}/cancel`).set(stranger.auth);
    expect(denied.status).toBe(403);
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: created.body.id } })).active).toBe(true);

    const ok = await request(app).post(`/api/subscriptions/${created.body.id}/cancel`).set(supporter.auth);
    expect(ok.status).toBe(200);
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: created.body.id } })).active).toBe(false);
    expect((await request(app).post("/api/subscriptions/99999/cancel").set(supporter.auth)).status).toBe(404);
  });

  it("scopes listings and paginates with a real count", async () => {
    for (const id of [31, 32, 33]) await subscribe(id);
    const otherSupporter = await createSupporter();
    await subscribe(34, { supporterAddress: otherSupporter.wallet }, otherSupporter.auth);

    const page1 = await request(app).get("/api/subscriptions").query({ page: 1, limit: 2 }).set(supporter.auth);
    expect(page1.status).toBe(200);
    expect(page1.body.items).toHaveLength(2);
    expect(page1.body.pagination).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2, nextCursor: "2" });
    const page2 = await request(app).get("/api/subscriptions").query({ page: 2, limit: 2 }).set(supporter.auth);
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.pagination.nextCursor).toBeNull();

    const asCreator = await request(app)
      .get("/api/subscriptions")
      .query({ creatorUsername: creator.username, supporterAddress: otherSupporter.wallet })
      .set(creator.auth);
    expect(asCreator.status).toBe(200);
    expect(asCreator.body.items).toHaveLength(1);
    expect(asCreator.body.items[0].creator.username).toBe(creator.username);

    const snoop = await request(app)
      .get("/api/subscriptions")
      .query({ supporterAddress: otherSupporter.wallet })
      .set(supporter.auth);
    expect(snoop.status).toBe(403);
  });
});
