jest.mock("../../prisma", () => ({
  __esModule: true,
  default: {
    subscription: {
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    donation: {
      upsert: jest.fn(),
    },
    $transaction: jest.fn(),
  },
}));

jest.mock("../../services/subscriptionNotifications", () => ({
  notifySubscriptionPaymentFailed: jest.fn(),
  notifySubscriptionRenewed: jest.fn(),
}));

jest.mock("../../services/goalService", () => ({
  applyDonationToGoals: jest.fn(),
}));

jest.mock("../../services/donationNotifications", () => ({
  notifyGoalsReached: jest.fn(),
}));

import { Subscription } from "@prisma/client";
import prisma from "../../prisma";
import { SubscriptionExecutor } from "../../services/subscriptionExecutor";
import { executorHealth } from "../../services/executorHealth";
import {
  notifySubscriptionPaymentFailed,
  notifySubscriptionRenewed,
} from "../../services/subscriptionNotifications";
import { applyDonationToGoals } from "../../services/goalService";
import { notifyGoalsReached } from "../../services/donationNotifications";
import {
  computeChargeBackoffMs,
  decodeChargeErrorReason,
  isContractChargeRejection,
  isExecutorSideChargeError,
  parseLastErrorReason,
  SubscriptionChargeErrorReason,
} from "../../services/subscriptionExecutor";

// `charge` and `submitCharge` are private; this type exposes exactly those
// two members for the tests below to call directly, instead of casting the
// whole executor instance to `any` and losing type-checking on everything
// else these tests touch on it.
type ExecutorTestAccess = {
  submitCharge: (subscription: Subscription) => Promise<string>;
  charge: (subscription: Subscription) => Promise<void>;
};

const mockedPrisma = prisma as unknown as {
  subscription: { findMany: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
  donation: { upsert: jest.Mock };
  $transaction: jest.Mock;
};
const mockedRenewed = notifySubscriptionRenewed as jest.Mock;
const mockedPaymentFailed = notifySubscriptionPaymentFailed as jest.Mock;
const mockedApplyToGoals = applyDonationToGoals as jest.Mock;
const mockedNotifyGoalsReached = notifyGoalsReached as jest.Mock;

const subscription = {
  id: 4,
  creatorId: 7,
  supporterAddress: "G supporter",
  token: "XLM",
  amount: 2.5,
  intervalSecs: 60,
  onChainId: 11,
  active: true,
  nextChargeAt: new Date(0),
  createdAt: new Date(0),
  updatedAt: new Date(0),
  lastChargeTxHash: null,
  lastChargedAt: null,
  lastError: null,
  failureNotifiedAt: null,
  subscribeTxHash: null,
} as never;

describe("SubscriptionExecutor donation indexing", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedPrisma.donation.upsert.mockResolvedValue({ id: 1 });
    mockedPrisma.subscription.update.mockResolvedValue(subscription);
    mockedPrisma.$transaction.mockImplementation(
      async (callback: ((client: typeof mockedPrisma) => Promise<unknown>) | Promise<unknown>[]) => {
        if (typeof callback === "function") {
          return callback(mockedPrisma);
        }
        return Promise.all(callback);
      }
    );
    mockedRenewed.mockResolvedValue(undefined);
    mockedApplyToGoals.mockResolvedValue([]);
    mockedNotifyGoalsReached.mockResolvedValue(undefined);
  });

  it("upserts a confirmed recurring charge by its on-chain identity", async () => {
    const executor = new SubscriptionExecutor() as unknown as ExecutorTestAccess;
    executor.submitCharge = jest.fn().mockResolvedValue("charge-tx");

    await executor.charge(subscription);

    expect(mockedPrisma.donation.upsert).toHaveBeenCalledWith({
      where: {
        transactionHash_operationIndex_eventIndex: {
          transactionHash: "charge-tx",
          operationIndex: 0,
          eventIndex: 0,
        },
      },
      update: {},
      create: expect.objectContaining({
        transactionHash: "charge-tx",
        onChainEventId: "charge-tx:0:0",
        operationIndex: 0,
        eventIndex: 0,
      }),
    });
    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("notifies the creator about goals the recurring charge carried to their target", async () => {
    const reachedGoal = { id: 3, creatorId: 7, title: "New mic", targetAmount: 100, currency: "XLM" };
    mockedApplyToGoals.mockResolvedValue([reachedGoal]);
    const executor = new SubscriptionExecutor() as unknown as ExecutorTestAccess;
    executor.submitCharge = jest.fn().mockResolvedValue("charge-tx");

    await executor.charge(subscription);

    expect(mockedApplyToGoals).toHaveBeenCalledWith(mockedPrisma, 7, "XLM", 2.5);
    expect(mockedNotifyGoalsReached).toHaveBeenCalledWith([reachedGoal]);
  });
});

describe("SubscriptionExecutor executor-side failures (#279)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedPrisma.subscription.update.mockResolvedValue(subscription);
    mockedPaymentFailed.mockResolvedValue(true);
  });

  it("does not penalize the subscriber when the executor account is unfunded", async () => {
    const executor = new SubscriptionExecutor() as unknown as ExecutorTestAccess;
    executor.submitCharge = jest
      .fn()
      .mockRejectedValue(new Error("Account not found: G-EXECUTOR"));

    await executor.charge(subscription);

    expect(mockedPaymentFailed).not.toHaveBeenCalled();
    expect(mockedPrisma.subscription.update).toHaveBeenCalledWith({
      where: { id: 4 },
      data: {
        lastError: "Account not found: G-EXECUTOR",
        nextChargeAt: expect.any(Date),
      },
    });
    expect(mockedPrisma.subscription.update.mock.calls[0][0].data.failureCount).toBeUndefined();
    expect(mockedPrisma.subscription.update.mock.calls[0][0].data.active).toBeUndefined();
  });

  it("does not penalize the subscriber when the executor cannot cover the fee", async () => {
    const executor = new SubscriptionExecutor() as unknown as ExecutorTestAccess;
    executor.submitCharge = jest.fn().mockRejectedValue(new Error("insufficient fee"));

    await executor.charge(subscription);

    expect(mockedPaymentFailed).not.toHaveBeenCalled();
    expect(mockedPrisma.subscription.update.mock.calls[0][0].data.failureCount).toBeUndefined();
  });

  it("still records a genuine on-chain failure against the subscriber and emails once", async () => {
    const executor = new SubscriptionExecutor() as unknown as ExecutorTestAccess;
    executor.submitCharge = jest
      .fn()
      .mockRejectedValue(new Error("Transaction abc failed on-chain"));

    await executor.charge(subscription);

    expect(mockedPaymentFailed).toHaveBeenCalledTimes(1);
    expect(mockedPrisma.subscription.update.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ failureCount: 1 })
    );
  });

  it("stores a typed InsufficientAllowance reason when the simulation error names it (#283)", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const executor = new SubscriptionExecutor() as any;
    executor.submitCharge = jest
      .fn()
      .mockRejectedValue(new Error("HostError: Error(Contract, #1)"));

    await executor.charge(subscription);

    expect(mockedPrisma.subscription.update.mock.calls[0][0].data.lastError).toBe(
      "InsufficientAllowance: HostError: Error(Contract, #1)"
    );
  });

  it("stores a typed InsufficientBalance reason when the simulation error names it (#283)", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const executor = new SubscriptionExecutor() as any;
    executor.submitCharge = jest
      .fn()
      .mockRejectedValue(new Error("HostError: Error(Contract, #2)"));

    await executor.charge(subscription);

    expect(mockedPrisma.subscription.update.mock.calls[0][0].data.lastError).toBe(
      "InsufficientBalance: HostError: Error(Contract, #2)"
    );
  });
});

describe("decodeChargeErrorReason (#283)", () => {
  it("maps contract error code #1 to InsufficientAllowance", () => {
    expect(decodeChargeErrorReason("Error(Contract, #1)")).toBe(
      SubscriptionChargeErrorReason.InsufficientAllowance
    );
  });

  it("maps contract error code #2 to InsufficientBalance", () => {
    expect(decodeChargeErrorReason("Error(Contract, #2)")).toBe(
      SubscriptionChargeErrorReason.InsufficientBalance
    );
  });

  it("returns undefined for an unrelated error message", () => {
    expect(decodeChargeErrorReason("Account not found: G...")).toBeUndefined();
  });

  it("returns undefined for an unrecognized contract error code", () => {
    expect(decodeChargeErrorReason("Error(Contract, #99)")).toBeUndefined();
  });

  it("maps contract error code #3 to TokenNotAllowed (#465)", () => {
    expect(decodeChargeErrorReason("Error(Contract, #3)")).toBe(
      SubscriptionChargeErrorReason.TokenNotAllowed
    );
  });

  it("maps contract error code #4 to AmountOutOfBounds (#465)", () => {
    expect(decodeChargeErrorReason("Error(Contract, #4)")).toBe(
      SubscriptionChargeErrorReason.AmountOutOfBounds
    );
  });
});

describe("SubscriptionExecutor multi-instance claiming (#394)", () => {
  // Emulates the columns a real Postgres claim UPDATE would serialize on: a
  // conditional claim succeeds only when the subscription is unclaimed or its
  // claim is older than the TTL, and exactly one concurrent caller can win.
  const subscriptionId = 4;
  const claims = new Map<number, { claimedAt: Date; claimedBy: string }>();

  beforeEach(() => {
    jest.clearAllMocks();
    claims.clear();
    mockedPrisma.donation.upsert.mockResolvedValue({ id: 1 });
    mockedPrisma.subscription.update.mockResolvedValue(subscription);
    mockedPrisma.$transaction.mockImplementation(
      async (callback: ((client: typeof mockedPrisma) => Promise<unknown>) | Promise<unknown>[]) => {
        if (typeof callback === "function") {
          return callback(mockedPrisma);
        }
        return Promise.all(callback);
      }
    );
    mockedRenewed.mockResolvedValue(undefined);
    mockedApplyToGoals.mockResolvedValue([]);
    mockedNotifyGoalsReached.mockResolvedValue(undefined);

    mockedPrisma.subscription.updateMany.mockImplementation(async (args: {
      where: {
        id: number;
        claimedBy?: string;
        OR?: { claimedAt: { lt: Date } | null }[];
      };
      data: { claimedAt: Date | null; claimedBy?: string | null };
    }) => {
      const { where, data } = args;
      const current = claims.get(where.id);

      if (data.claimedAt instanceof Date) {
        const expiredBefore = where.OR?.find(
          (clause) => clause.claimedAt && "lt" in clause.claimedAt
        )?.claimedAt as { lt: Date } | undefined;
        const claimable =
          !current ||
          (expiredBefore instanceof Object && current.claimedAt < expiredBefore.lt);
        if (!claimable) return { count: 0 };
        claims.set(where.id, {
          claimedAt: data.claimedAt,
          claimedBy: data.claimedBy as string,
        });
        return { count: 1 };
      }

      // Release: only the instance that still owns the claim may clear it.
      if (where.claimedBy && current?.claimedBy !== where.claimedBy) {
        return { count: 0 };
      }
      claims.delete(where.id);
      return { count: 1 };
    });
  });

  function executorWithCharge(submitCharge: jest.Mock): SubscriptionExecutor {
    const executor = new SubscriptionExecutor();
    (executor as unknown as { submitCharge: jest.Mock }).submitCharge = submitCharge;
    return executor;
  }

  it("submits exactly one charge when two executors tick concurrently", async () => {
    // Hold both findMany calls until both instances have loaded the due
    // subscription, so the two ticks genuinely overlap at the claim step
    // (simulating two backend instances, not the same instance's running flag).
    let findManyCalls = 0;
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    mockedPrisma.subscription.findMany.mockImplementation(async () => {
      findManyCalls += 1;
      if (findManyCalls === 2) openGate();
      await gate;
      return [subscription];
    });

    const submitCharge = jest.fn().mockResolvedValue("charge-tx");
    const first = executorWithCharge(submitCharge);
    const second = executorWithCharge(submitCharge);

    await Promise.all([first.tick(), second.tick()]);

    expect(mockedPrisma.subscription.findMany).toHaveBeenCalledTimes(2);
    expect(submitCharge).toHaveBeenCalledTimes(1);
    // The winning instance released its claim when the charge finished.
    expect(claims.has(subscriptionId)).toBe(false);
  });

  it("skips a subscription another live instance is still charging", async () => {
    claims.set(subscriptionId, {
      claimedAt: new Date(),
      claimedBy: "other-live-instance",
    });
    mockedPrisma.subscription.findMany.mockResolvedValue([subscription]);

    const submitCharge = jest.fn().mockResolvedValue("charge-tx");
    await executorWithCharge(submitCharge).tick();

    expect(submitCharge).not.toHaveBeenCalled();
    expect(claims.get(subscriptionId)?.claimedBy).toBe("other-live-instance");
  });

  it("reclaims and charges a subscription abandoned by a crashed instance after the TTL", async () => {
    claims.set(subscriptionId, {
      claimedAt: new Date(Date.now() - 10 * 60_000),
      claimedBy: "crashed-instance",
    });
    mockedPrisma.subscription.findMany.mockResolvedValue([subscription]);

    const submitCharge = jest.fn().mockResolvedValue("charge-tx");
    await executorWithCharge(submitCharge).tick();

    expect(submitCharge).toHaveBeenCalledTimes(1);
    expect(claims.has(subscriptionId)).toBe(false);
  });
});

describe("SubscriptionExecutor run health (#500)", () => {
  const makeSubscription = (id: number) =>
    ({
      id,
      creatorId: id,
      supporterAddress: `G supporter ${id}`,
      token: "XLM",
      amount: 2.5,
      intervalSecs: 60,
      onChainId: id,
      active: true,
      nextChargeAt: new Date(0),
      createdAt: new Date(0),
      updatedAt: new Date(0),
      lastChargeTxHash: null,
      lastChargedAt: null,
      lastError: null,
      failureCount: 0,
      failureNotifiedAt: null,
      subscribeTxHash: null,
    }) as never;

  function executorWithCharge(submitCharge: jest.Mock): SubscriptionExecutor {
    const executor = new SubscriptionExecutor();
    (executor as unknown as { submitCharge: jest.Mock }).submitCharge = submitCharge;
    return executor;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    executorHealth.reset();
    executorHealth.markEnabled(60_000);
    mockedPrisma.subscription.updateMany.mockResolvedValue({ count: 1 });
    mockedPrisma.subscription.update.mockResolvedValue(subscription);
    mockedPrisma.donation.upsert.mockResolvedValue({ id: 1 });
    mockedPrisma.$transaction.mockImplementation(
      async (callback: ((client: typeof mockedPrisma) => Promise<unknown>) | Promise<unknown>[]) => {
        if (typeof callback === "function") {
          return callback(mockedPrisma);
        }
        return Promise.all(callback);
      }
    );
    mockedRenewed.mockResolvedValue(undefined);
    mockedPaymentFailed.mockResolvedValue(true);
    mockedApplyToGoals.mockResolvedValue([]);
    mockedNotifyGoalsReached.mockResolvedValue(undefined);
  });

  it("reports unhealthy when every charge in a run fails", async () => {
    const due = [makeSubscription(1), makeSubscription(2), makeSubscription(3)];
    mockedPrisma.subscription.findMany.mockResolvedValue(due);
    const submitCharge = jest
      .fn()
      .mockRejectedValue(new Error("Transaction tx failed on-chain"));

    await executorWithCharge(submitCharge).tick();

    const health = executorHealth.getHealth();
    expect(submitCharge).toHaveBeenCalledTimes(3);
    expect(health.status).toBe("unhealthy");
    expect(health.lastRun).toMatchObject({
      successCount: 0,
      failureCount: 3,
      attemptedCount: 3,
      status: "failed",
    });
    expect(health.recentCharges.failureCount).toBe(3);
  });

  it("reports degraded when only some charges in a run fail", async () => {
    const due = [makeSubscription(1), makeSubscription(2), makeSubscription(3)];
    mockedPrisma.subscription.findMany.mockResolvedValue(due);
    const failingIds = new Set([2, 3]);
    const submitCharge = jest
      .fn()
      .mockImplementation(async (sub: { id: number }) => {
        if (failingIds.has(sub.id)) {
          throw new Error("Transaction tx failed on-chain");
        }
        return "charge-tx";
      });

    await executorWithCharge(submitCharge).tick();

    const health = executorHealth.getHealth();
    expect(health.status).toBe("degraded");
    expect(health.lastRun).toMatchObject({
      successCount: 1,
      failureCount: 2,
      attemptedCount: 3,
      status: "degraded",
    });
  });

  it("reports ok when every charge in a run succeeds", async () => {
    const due = [makeSubscription(1), makeSubscription(2), makeSubscription(3)];
    mockedPrisma.subscription.findMany.mockResolvedValue(due);
    const submitCharge = jest.fn().mockResolvedValue("charge-tx");

    await executorWithCharge(submitCharge).tick();

    const health = executorHealth.getHealth();
    expect(health.status).toBe("ok");
    expect(health.lastRun).toMatchObject({
      successCount: 3,
      failureCount: 0,
      attemptedCount: 3,
      status: "ok",
    });
    expect(health.recentCharges.successCount).toBe(3);
  });
});

describe("parseLastErrorReason (#283)", () => {
  it("recovers the reason encoded by recordFailure", () => {
    expect(
      parseLastErrorReason("InsufficientAllowance: Transaction abc failed on-chain")
    ).toBe(SubscriptionChargeErrorReason.InsufficientAllowance);
    expect(
      parseLastErrorReason("InsufficientBalance: Transaction abc failed on-chain")
    ).toBe(SubscriptionChargeErrorReason.InsufficientBalance);
  });

  it("returns undefined for a plain, undecorated lastError", () => {
    expect(parseLastErrorReason("Transaction abc failed on-chain")).toBeUndefined();
  });

  it("recovers the new #465 guardrail reasons too", () => {
    expect(
      parseLastErrorReason("TokenNotAllowed: Transaction abc failed on-chain")
    ).toBe(SubscriptionChargeErrorReason.TokenNotAllowed);
    expect(
      parseLastErrorReason("AmountOutOfBounds: Transaction abc failed on-chain")
    ).toBe(SubscriptionChargeErrorReason.AmountOutOfBounds);
  });

  it("returns undefined for null/undefined", () => {
    expect(parseLastErrorReason(null)).toBeUndefined();
    expect(parseLastErrorReason(undefined)).toBeUndefined();
  });
});

describe("SubscriptionExecutor transient RPC failures and backoff (#669)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedPrisma.subscription.update.mockResolvedValue(subscription);
    mockedPrisma.donation.upsert.mockResolvedValue({ id: 1 });
    mockedPrisma.$transaction.mockImplementation(
      async (callback: ((client: typeof mockedPrisma) => Promise<unknown>) | Promise<unknown>[]) => {
        if (typeof callback === "function") {
          return callback(mockedPrisma);
        }
        return Promise.all(callback);
      }
    );
    mockedPaymentFailed.mockResolvedValue(true);
    mockedRenewed.mockResolvedValue(undefined);
    mockedApplyToGoals.mockResolvedValue([]);
    mockedNotifyGoalsReached.mockResolvedValue(undefined);
  });

  it("classifies RPC/transport/timeout errors as executor-side, not contract rejections", () => {
    const rpcAggregate = Object.assign(
      new Error("Soroban RPC sendTransaction failed on all configured endpoints (2)"),
      { cause: new Error("HTTP 503 Service Unavailable") }
    );
    expect(isExecutorSideChargeError(rpcAggregate)).toBe(true);
    expect(isContractChargeRejection(rpcAggregate)).toBe(false);

    expect(isExecutorSideChargeError(new Error("Transaction abc did not confirm within 30s"))).toBe(
      true
    );
    expect(isExecutorSideChargeError(new Error("connect ECONNRESET 10.0.0.1:443"))).toBe(true);
    expect(isExecutorSideChargeError(new Error("request timed out after 10000ms"))).toBe(true);

    // A contract revert wrapped inside the failover aggregate must still be treated
    // as a contract rejection, not an executor-side outage.
    const wrappedRevert = Object.assign(
      new Error("Soroban RPC prepareTransaction failed on all configured endpoints (1)"),
      { cause: new Error("HostError: Error(Contract, #2)") }
    );
    expect(isContractChargeRejection(wrappedRevert)).toBe(true);
    expect(isExecutorSideChargeError(wrappedRevert)).toBe(false);
  });

  it("never deactivates a subscription or increments failureCount across > 24 ticks of RPC outages", async () => {
    const executor = new SubscriptionExecutor() as unknown as ExecutorTestAccess;
    const outageErrors = [
      Object.assign(
        new Error("Soroban RPC getAccount failed on all configured endpoints (2)"),
        { cause: new Error("request timed out after 10000ms") }
      ),
      new Error("Transaction deadbeef did not confirm within 30s"),
      new Error("fetch failed: ECONNRESET"),
    ];
    let callIdx = 0;
    executor.submitCharge = jest.fn().mockImplementation(async () => {
      const err = outageErrors[callIdx % outageErrors.length];
      callIdx += 1;
      throw err;
    });

    const state = {
      ...(subscription as unknown as Record<string, unknown>),
      active: true,
      failureCount: 0,
      nextChargeAt: new Date(0),
    };

    mockedPrisma.subscription.update.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(state, data);
        return state;
      }
    );

    // Simulate 30 consecutive failed ticks (> 24)
    for (let tick = 0; tick < 30; tick++) {
      await executor.charge({ ...state } as unknown as Subscription);
    }

    expect(state.active).toBe(true);
    expect(state.failureCount).toBe(0);
    expect(mockedPaymentFailed).not.toHaveBeenCalled();
    expect(state.nextChargeAt).toBeInstanceOf(Date);
    expect((state.nextChargeAt as Date).getTime()).toBeGreaterThan(Date.now());
  });

  it("backs off nextChargeAt exponentially on repeated transient failures and resets on success", async () => {
    const randomSpy = jest.spyOn(Math, "random").mockReturnValue(1);
    const nowSpy = jest.spyOn(Date, "now");
    try {
      const executor = new SubscriptionExecutor() as unknown as ExecutorTestAccess;
      executor.submitCharge = jest
        .fn()
        .mockRejectedValueOnce(new Error("Transaction t1 did not confirm within 30s"))
        .mockRejectedValueOnce(new Error("Transaction t2 did not confirm within 30s"))
        .mockRejectedValueOnce(new Error("Transaction t3 did not confirm within 30s"))
        .mockResolvedValueOnce("recovered-tx")
        .mockRejectedValueOnce(new Error("Transaction t4 did not confirm within 30s"));

      const baseTime = 1_700_000_000_000;
      const delays: number[] = [];

      for (let i = 0; i < 3; i++) {
        nowSpy.mockReturnValue(baseTime);
        await executor.charge(subscription);
        const updateData = mockedPrisma.subscription.update.mock.calls[i][0].data;
        delays.push((updateData.nextChargeAt as Date).getTime() - baseTime);
      }

      // Exponential growth: 2m -> 4m -> 8m
      expect(delays[0]).toBe(2 * 60_000);
      expect(delays[1]).toBe(4 * 60_000);
      expect(delays[2]).toBe(8 * 60_000);
      expect(delays[1]).toBeGreaterThan(delays[0]);
      expect(delays[2]).toBeGreaterThan(delays[1]);

      // Succeed once — streak resets
      nowSpy.mockReturnValue(baseTime);
      await executor.charge(subscription);

      // Next transient failure starts back at the initial backoff delay
      nowSpy.mockReturnValue(baseTime);
      await executor.charge(subscription);
      const afterResetData =
        mockedPrisma.subscription.update.mock.calls[
          mockedPrisma.subscription.update.mock.calls.length - 1
        ][0].data;
      expect((afterResetData.nextChargeAt as Date).getTime() - baseTime).toBe(2 * 60_000);
    } finally {
      randomSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it("counts genuine contract-level rejections, backs off before the limit, and deactivates at 3", async () => {
    const executor = new SubscriptionExecutor() as unknown as ExecutorTestAccess;
    const wrappedContractError = Object.assign(
      new Error("Soroban RPC prepareTransaction failed on all configured endpoints (1)"),
      { cause: new Error("HostError: Error(Contract, #1)") }
    );
    executor.submitCharge = jest.fn().mockRejectedValue(wrappedContractError);

    const state = {
      ...(subscription as unknown as Record<string, unknown>),
      active: true,
      failureCount: 0,
      failureNotifiedAt: null as Date | null,
      lastError: null as string | null,
      nextChargeAt: new Date(0),
    };

    mockedPrisma.subscription.update.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(state, data);
        return state;
      }
    );

    // Attempt 1: failureCount = 1, active = true, nextChargeAt backed off, email sent once
    await executor.charge({ ...state } as unknown as Subscription);
    expect(state.failureCount).toBe(1);
    expect(state.active).toBe(true);
    expect((state.nextChargeAt as Date).getTime()).toBeGreaterThan(Date.now());
    expect(mockedPaymentFailed).toHaveBeenCalledTimes(1);

    // Attempt 2: failureCount = 2, active = true, no duplicate email
    await executor.charge({ ...state } as unknown as Subscription);
    expect(state.failureCount).toBe(2);
    expect(state.active).toBe(true);
    expect(mockedPaymentFailed).toHaveBeenCalledTimes(1);

    // Attempt 3: failureCount = 3 -> deactivated
    await executor.charge({ ...state } as unknown as Subscription);
    expect(state.failureCount).toBe(3);
    expect(state.active).toBe(false);
    expect(state.lastError).toMatch(/^InsufficientAllowance:/);
  });

  it("caps computeChargeBackoffMs at maxDelayMs", () => {
    const delay = computeChargeBackoffMs(20, {
      baseDelayMs: 60_000,
      maxDelayMs: 300_000,
      random: () => 1,
    });
    expect(delay).toBe(300_000);
  });
});
