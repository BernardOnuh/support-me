import request from "supertest";
import prisma from "../prisma";
import withdrawalsRouter from "../routes/withdrawals";
import { appWith, createCreator, createSupporter, resetDatabase } from "./helpers";

const app = appWith("/api/withdrawals", withdrawalsRouter);
let creator: Awaited<ReturnType<typeof createCreator>>;

beforeEach(async () => {
  await resetDatabase();
  creator = await createCreator("withdraw-creator");
});

afterAll(async () => {
  await prisma.$disconnect();
});

function withdraw(anchorTxId: string, overrides: Record<string, unknown> = {}, auth = creator.auth) {
  return request(app)
    .post("/api/withdrawals")
    .set(auth)
    .send({ creatorUsername: creator.username, amountIn: 25.5, currency: "USDC", anchorTxId, ...overrides });
}

describe("withdrawal idempotency against Postgres", () => {
  it("stores a self-reported completion as unverified pending_anchor", async () => {
    const res = await withdraw("anchor-1", { status: "completed" });
    expect(res.status).toBe(201);
    const row = await prisma.withdrawal.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row).toMatchObject({ status: "pending_anchor", verified: false });
    expect(row.amountIn.toString()).toBe("25.5");
  });

  it("replays a repeated anchorTxId with 200 and does not duplicate or overwrite", async () => {
    const first = await withdraw("anchor-2");
    const replay = await withdraw("anchor-2", { amountIn: 999 });
    expect(first.status).toBe(201);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    expect(await prisma.withdrawal.count()).toBe(1);
    expect((await prisma.withdrawal.findFirstOrThrow()).amountIn.toString()).toBe("25.5");
  });

  it("creates exactly one row when the same anchor transaction is reported concurrently", async () => {
    const responses = await Promise.all(Array.from({ length: 10 }, () => withdraw("anchor-race")));
    expect(await prisma.withdrawal.count()).toBe(1);
    for (const res of responses) expect([200, 201]).toContain(res.status);
    expect(responses.filter((r) => r.status === 201).length).toBeLessThanOrEqual(1);
    expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
  });

  it("scopes the unique key per creator: another creator may reuse an anchorTxId", async () => {
    const other = await createCreator("other-withdraw-creator");
    expect((await withdraw("shared-id")).status).toBe(201);
    const res = await withdraw("shared-id", { creatorUsername: other.username }, other.auth);
    expect(res.status).toBe(201);
    expect(await prisma.withdrawal.count()).toBe(2);
  });

  it("raises a real P2002 on the (creatorId, anchorTxId) unique constraint", async () => {
    const data = { creatorId: creator.creatorId, amountIn: 1, anchorTxId: "dup" };
    await prisma.withdrawal.create({ data });
    await expect(prisma.withdrawal.create({ data })).rejects.toMatchObject({
      code: "P2002",
      meta: { target: ["creatorId", "anchorTxId"] },
    });
  });

  it("raises a real P2003 for a withdrawal on a missing creator and restricts creator deletion", async () => {
    await expect(
      prisma.withdrawal.create({ data: { creatorId: 424242, amountIn: 1, anchorTxId: "orphan" } })
    ).rejects.toMatchObject({ code: "P2003" });
    await withdraw("kept");
    await expect(prisma.creator.delete({ where: { id: creator.creatorId } })).rejects.toMatchObject({ code: "P2003" });
  });

  it("only lets the profile owner record and list withdrawals, with real pagination", async () => {
    const stranger = await createSupporter();
    expect((await withdraw("anchor-x", {}, stranger.auth)).status).toBe(403);
    expect((await withdraw("anchor-y", { creatorUsername: "ghost" })).status).toBe(404);
    for (const id of ["m1", "m2", "m3"]) await withdraw(id);
    const page = await request(app).get("/api/withdrawals").query({ page: 1, limit: 2 }).set(creator.auth);
    expect(page.body.items).toHaveLength(2);
    expect(page.body.pagination).toMatchObject({ total: 3, totalPages: 2, nextCursor: "2" });
    expect((await request(app).get("/api/withdrawals").set(stranger.auth)).body.items).toHaveLength(0);
  });
});
