import request from "supertest";
import prisma from "../prisma";
import goalsRouter from "../routes/goals";
import { applyDonationToGoals, resetDueGoals } from "../services/goalService";
import { appWith, createCreator, createSupporter, resetDatabase } from "./helpers";

// Notification e-mail is outbound only; everything else is real Postgres.
jest.mock("../services/donationNotifications", () => ({
  notifyDonationReceived: jest.fn().mockResolvedValue(undefined),
  notifyDonationConfirmation: jest.fn().mockResolvedValue(undefined),
  notifyGoalsReached: jest.fn().mockResolvedValue(undefined),
}));

const app = appWith("/api/goals", goalsRouter);
let creator: Awaited<ReturnType<typeof createCreator>>;

beforeEach(async () => {
  await resetDatabase();
  creator = await createCreator("goal-creator");
});

afterAll(async () => {
  await prisma.$disconnect();
});

/** One donation recorded the way the listener/executor does: inside its own transaction. */
function donate(amount: number, currency = "XLM") {
  return prisma.$transaction((tx) => applyDonationToGoals(tx, creator.creatorId, currency, amount));
}

async function amountOf(id: number) {
  return (await prisma.goal.findUniqueOrThrow({ where: { id } })).currentAmount.toString();
}

describe("concurrent donations to a goal (#262)", () => {
  it("reports the target crossing exactly once and completes the goal", async () => {
    const goal = await prisma.goal.create({ data: { creatorId: creator.creatorId, targetAmount: 50, currency: "XLM" } });
    const results = await Promise.all(Array.from({ length: 20 }, () => donate(10)));
    expect(results.flat().filter((g) => g.id === goal.id)).toHaveLength(1);
    expect((await prisma.goal.findUniqueOrThrow({ where: { id: goal.id } })).status).toBe("COMPLETED");
    // Donations that start after completion skip the (no longer ACTIVE) goal by design,
    // so the total is at least the target and a whole number of donations.
    const total = Number(await amountOf(goal.id));
    expect(total).toBeGreaterThanOrEqual(50);
    expect(total % 10).toBe(0);
  });

  it("loses no increments while below target (the #262 lost-update race)", async () => {
    const goal = await prisma.goal.create({ data: { creatorId: creator.creatorId, targetAmount: 1000, currency: "XLM" } });
    const results = await Promise.all(Array.from({ length: 20 }, () => donate(10)));
    expect(await amountOf(goal.id)).toBe("200");
    expect(results.flat()).toHaveLength(0);
    expect((await donate(800)).map((g) => g.id)).toEqual([goal.id]);
  });

  it("keeps exact decimal totals under concurrency (0.1 x 10 reaches 1)", async () => {
    const goal = await prisma.goal.create({ data: { creatorId: creator.creatorId, targetAmount: 1, currency: "XLM" } });
    const results = await Promise.all(Array.from({ length: 10 }, () => donate(0.1)));
    expect(await amountOf(goal.id)).toBe("1");
    expect(results.flat()).toHaveLength(1);
  });

  it("never completes a recurring goal but still reports the crossing once and sums every donation", async () => {
    const goal = await prisma.goal.create({
      data: { creatorId: creator.creatorId, targetAmount: 30, currency: "XLM", recurring: true,
        recurrenceInterval: "WEEKLY", currentPeriodEnd: new Date(Date.now() + 86_400_000) },
    });
    const results = await Promise.all(Array.from({ length: 10 }, () => donate(10)));
    expect(await amountOf(goal.id)).toBe("100");
    expect(results.flat()).toHaveLength(1);
    expect((await prisma.goal.findUniqueOrThrow({ where: { id: goal.id } })).status).toBe("ACTIVE");
  });

  it("applies the full amount to every matching active goal and ignores other currencies", async () => {
    const [a, b, usdc] = await Promise.all([
      prisma.goal.create({ data: { creatorId: creator.creatorId, targetAmount: 1000, currency: "XLM" } }),
      prisma.goal.create({ data: { creatorId: creator.creatorId, targetAmount: 1000, currency: "XLM" } }),
      prisma.goal.create({ data: { creatorId: creator.creatorId, targetAmount: 1000, currency: "USDC" } }),
    ]);
    await Promise.all(Array.from({ length: 5 }, () => donate(3)));
    expect(await amountOf(a.id)).toBe("15");
    expect(await amountOf(b.id)).toBe("15");
    expect(await amountOf(usdc.id)).toBe("0");
  });
});

describe("recurring period reset", () => {
  it("records the finished period, zeroes the goal and advances the period once even when raced", async () => {
    const goal = await prisma.goal.create({
      data: { creatorId: creator.creatorId, targetAmount: 10, currentAmount: 12, currency: "XLM", recurring: true,
        recurrenceInterval: "WEEKLY", currentPeriodEnd: new Date(Date.now() - 60_000) },
    });
    const counts = await Promise.all([resetDueGoals(), resetDueGoals(), resetDueGoals()]);
    expect(counts.reduce((a, r) => a + r.reset, 0)).toBe(1);
    expect(counts.reduce((a, r) => a + r.failed, 0)).toBe(0);
    const periods = await prisma.goalPeriod.findMany({ where: { goalId: goal.id } });
    expect(periods).toHaveLength(1);
    expect(periods[0].raised.toString()).toBe("12");
    expect(periods[0].reached).toBe(true);
    const after = await prisma.goal.findUniqueOrThrow({ where: { id: goal.id } });
    expect(after.currentAmount.toString()).toBe("0");
    expect(after.currentPeriodEnd!.getTime()).toBeGreaterThan(Date.now());
  });
});

describe("goal routes and cascade rules", () => {
  it("creates, edits (auto-completing on a lowered target) and deletes a goal; owners only", async () => {
    const created = await request(app).post(`/api/goals/${creator.username}`).set(creator.auth)
      .send({ targetAmount: 100, currency: "XLM", title: "Mic" });
    expect(created.status).toBe(201);
    const id = created.body.id as number;

    const stranger = await createSupporter();
    expect((await request(app).put(`/api/goals/${id}`).set(stranger.auth).send({ title: "x" })).status).toBe(403);
    expect((await request(app).post(`/api/goals/${creator.username}`).set(stranger.auth)
      .send({ targetAmount: 1 })).status).toBe(403);

    await donate(40);
    const lowered = await request(app).put(`/api/goals/${id}`).set(creator.auth).send({ targetAmount: 25 });
    expect(lowered.status).toBe(200);
    expect(lowered.body.status).toBe("COMPLETED");
    expect((await request(app).put(`/api/goals/${id}`).set(creator.auth).send({ status: "ACTIVE" })).status).toBe(400);

    const list = await request(app).get(`/api/goals/${creator.username}`).query({ status: "COMPLETED" });
    expect(list.body.items).toHaveLength(1);

    expect((await request(app).delete(`/api/goals/${id}`).set(creator.auth)).status).toBe(204);
    expect(await prisma.goal.count()).toBe(0);
  });

  it("cascades goal deletion to its period history", async () => {
    const goal = await prisma.goal.create({ data: { creatorId: creator.creatorId, targetAmount: 5, currency: "XLM" } });
    await prisma.goalPeriod.create({
      data: { goalId: goal.id, start: new Date(0), end: new Date(1000), raised: 1, targetAmount: 5, reached: false },
    });
    await prisma.goal.delete({ where: { id: goal.id } });
    expect(await prisma.goalPeriod.count()).toBe(0);
  });

  it("cascades User -> Creator -> Goal -> GoalPeriod on a hard user delete", async () => {
    const goal = await prisma.goal.create({ data: { creatorId: creator.creatorId, targetAmount: 5, currency: "XLM" } });
    await prisma.goalPeriod.create({
      data: { goalId: goal.id, start: new Date(0), end: new Date(1000), raised: 1, targetAmount: 5, reached: false },
    });
    await prisma.user.delete({ where: { id: creator.userId } });
    expect(await prisma.creator.count()).toBe(0);
    expect(await prisma.goal.count()).toBe(0);
    expect(await prisma.goalPeriod.count()).toBe(0);
  });

  it("rejects a goal for a missing creator with a real P2003", async () => {
    await expect(
      prisma.goal.create({ data: { creatorId: 31337, targetAmount: 5, currency: "XLM" } })
    ).rejects.toMatchObject({ code: "P2003" });
  });
});
