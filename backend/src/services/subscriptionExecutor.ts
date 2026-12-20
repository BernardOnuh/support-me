import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import prisma from "../prisma";
import { Subscription } from "@prisma/client";
import {
  notifySubscriptionPaymentFailed,
  notifySubscriptionRenewed,
} from "./subscriptionNotifications";
import { withSorobanRpcServer } from "./sorobanRpc";
import { isTransientSorobanError } from "./retry";
import { getAccountBalanceXlm } from "./sorobanContracts";
import { executorHealth } from "./executorHealth";
import { applyDonationToGoals } from "./goalService";
import { notifyGoalsReached } from "./donationNotifications";
import { log } from "../lib/logger";
import * as Sentry from "@sentry/node";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";

import { config } from "../config";
import { toAmount } from "../lib/money";
import {
  getExecutorLowBalanceXlm,
  getFriendbotUrl,
  getNetworkPassphrase,
  isTestnetLike,
} from "./stellarNetwork";
import { networkReset } from "./networkReset";

const getDonationContractId = (): string | undefined => config.donationContractId || undefined;
const getExecutorSecretKey = (): string | undefined => config.executorSecretKey || undefined;
const getPollIntervalMs = (): number => {
  const configured = Number(process.env.SUBSCRIPTION_EXECUTOR_POLL_INTERVAL_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 60_000;
};

/**
 * How often the executor re-reads its own XLM balance while running (#670).
 * Defaults to 10 minutes so fee drain surfaces in `/health/executor` before
 * charges start failing, without adding an RPC call to every 60s tick.
 */
const DEFAULT_BALANCE_REFRESH_INTERVAL_MS = 10 * 60_000;
const getBalanceRefreshIntervalMs = (): number => {
  const configured = Number(process.env.SUBSCRIPTION_EXECUTOR_BALANCE_REFRESH_INTERVAL_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_BALANCE_REFRESH_INTERVAL_MS;
};

/**
 * How long a claim may be held before another instance may take it over
 * (#394). Must comfortably exceed the longest possible charge attempt
 * (`confirm()` alone waits up to 30s), so a slow-but-alive instance is not
 * pre-empted mid-charge, while still letting a later tick recover a
 * subscription from a crashed one.
 */
const getClaimTtlMs = (): number => {
  const configured = Number(process.env.SUBSCRIPTION_EXECUTOR_CLAIM_TTL_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 5 * 60_000;
};

/**
 * Identifies this process's claims (#394). Only used for diagnostics (which
 * instance holds a subscription) and to make a release conditional on still
 * owning the claim, so an instance whose claim expired and was taken over
 * cannot clear the new owner's claim.
 */
const EXECUTOR_INSTANCE_ID = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

const DEFAULT_BACKOFF_BASE_MS = 2 * 60_000;
const DEFAULT_BACKOFF_MAX_MS = 60 * 60_000;
const MAX_CONTRACT_FAILURE_ATTEMPTS = 3;

const getBackoffBaseMs = (): number => {
  const configured = Number(process.env.SUBSCRIPTION_EXECUTOR_BACKOFF_BASE_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_BACKOFF_BASE_MS;
};

const getBackoffMaxMs = (): number => {
  const configured = Number(process.env.SUBSCRIPTION_EXECUTOR_BACKOFF_MAX_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_BACKOFF_MAX_MS;
};

/**
 * Computes exponential backoff with light jitter ([0.75, 1.0]) for a failed
 * subscription charge attempt (#669), capped at `maxDelayMs`.
 */
export function computeChargeBackoffMs(
  attempt: number,
  options: { baseDelayMs?: number; maxDelayMs?: number; random?: () => number } = {}
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const base = options.baseDelayMs ?? getBackoffBaseMs();
  const max = Math.max(base, options.maxDelayMs ?? getBackoffMaxMs());
  const random = options.random ?? Math.random;
  const ceiling = Math.min(max, base * 2 ** (safeAttempt - 1));
  return Math.round(ceiling * (0.75 + random() * 0.25));
}

/**
 * Identifies genuine contract-level rejections (simulation reverts or failed
 * on-chain transactions). Only these failures should count toward
 * subscription deactivation (#669).
 */
const CONTRACT_REJECTION_PATTERNS = [
  /Error\(Contract,\s*#?\d+\)/i,
  /failed on-chain/i,
  /\brevert(?:ed)?\b/i,
  /\bHostError\b/i,
];

function unwrapErrorCause(error: unknown): unknown {
  return (error as { cause?: unknown } | null)?.cause;
}

export function isContractChargeRejection(errorOrMessage: unknown): boolean {
  const message = errorMessage(errorOrMessage);
  const cause = unwrapErrorCause(errorOrMessage);
  const causeMsg = cause !== undefined ? errorMessage(cause) : "";

  if (
    decodeChargeErrorReason(message) !== undefined ||
    (causeMsg && decodeChargeErrorReason(causeMsg) !== undefined)
  ) {
    return true;
  }

  return CONTRACT_REJECTION_PATTERNS.some(
    (pattern) => pattern.test(message) || (causeMsg ? pattern.test(causeMsg) : false)
  );
}

/**
 * Errors that describe the executor's own account or Soroban RPC / transport
 * infrastructure rather than the subscription being charged (#279, #669):
 * an unfunded executor account, an insufficient fee, RPC outages across
 * configured endpoints, network/transport errors, or confirmation timeouts.
 * Counting these against the subscriber would deactivate subscriptions and
 * email supporters over a backend or infrastructure outage, so they are
 * reported (Sentry, health, lastError) and backed off without incrementing
 * failureCount, deactivating, or sending a failure notice. A real on-chain
 * contract rejection is left alone and still counts.
 */
const EXECUTOR_SIDE_ERROR_PATTERNS = [
  /account not found/i,
  /insufficient fee/i,
  /fee is not sufficient/i,
  /txInsufficientFee/i,
  /did not confirm/i,
  /failed on all configured endpoints/i,
  /exceeded its total timeout/i,
  /json-rpc response did not include a result/i,
  /donation contract is not configured/i,
];

export function isExecutorSideChargeError(errorOrMessage: unknown): boolean {
  // Never misclassify a contract revert (even when wrapped inside a
  // "failed on all configured endpoints" aggregate error) as executor-side.
  if (isContractChargeRejection(errorOrMessage)) {
    return false;
  }

  const message = errorMessage(errorOrMessage);
  const cause = unwrapErrorCause(errorOrMessage);
  const causeMsg = cause !== undefined ? errorMessage(cause) : "";

  if (
    EXECUTOR_SIDE_ERROR_PATTERNS.some(
      (pattern) => pattern.test(message) || (causeMsg ? pattern.test(causeMsg) : false)
    )
  ) {
    return true;
  }

  if (isTransientSorobanError(errorOrMessage)) {
    return true;
  }
  if (cause !== undefined && isTransientSorobanError(cause)) {
    return true;
  }

  return false;
}

/**
 * The donation contract's `ChargeError` discriminants (#283), mirrored from
 * `contracts/donation/src/lib.rs`'s `#[contracterror] enum ChargeError`.
 * Soroban reports a contract revert's error code in both the simulation
 * error string and a failed transaction's diagnostic text as
 * `Error(Contract, #<code>)`; keep these two in sync with the Rust enum.
 */
export enum SubscriptionChargeErrorReason {
  InsufficientAllowance = "InsufficientAllowance",
  InsufficientBalance = "InsufficientBalance",
  // #465: the contract re-validates the token allowlist and min/max bounds
  // on every charge, not just at `subscribe` time, so an emergency token
  // removal or a tightened limit can fail an otherwise-due charge too.
  TokenNotAllowed = "TokenNotAllowed",
  AmountOutOfBounds = "AmountOutOfBounds",
}

const CONTRACT_ERROR_CODE_TO_REASON: Record<number, SubscriptionChargeErrorReason> = {
  1: SubscriptionChargeErrorReason.InsufficientAllowance,
  2: SubscriptionChargeErrorReason.InsufficientBalance,
  3: SubscriptionChargeErrorReason.TokenNotAllowed,
  4: SubscriptionChargeErrorReason.AmountOutOfBounds,
};

/** Reverse of `CONTRACT_ERROR_CODE_TO_REASON`, for re-encoding a decoded reason back into its `Error(Contract, #<code>)` form. */
const REASON_TO_CONTRACT_ERROR_CODE: Record<SubscriptionChargeErrorReason, number> =
  Object.fromEntries(
    Object.entries(CONTRACT_ERROR_CODE_TO_REASON).map(([code, reason]) => [reason, Number(code)])
  ) as Record<SubscriptionChargeErrorReason, number>;

/**
 * Extracts the donation contract's `ChargeError` discriminant from a
 * Soroban simulation or transaction failure message, e.g.
 * `"... HostError: Error(Contract, #1) ..."`. Returns `undefined` when the
 * message doesn't carry a recognized `Error(Contract, #<code>)` marker —
 * e.g. an executor-side or network error — so callers fall back to the
 * existing generic-message handling instead of misreporting a reason.
 */
export function decodeChargeErrorReason(
  message: string
): SubscriptionChargeErrorReason | undefined {
  const match = /Error\(Contract,\s*#(\d+)\)/.exec(message);
  if (!match) return undefined;
  const code = Number(match[1]);
  return CONTRACT_ERROR_CODE_TO_REASON[code];
}

/**
 * Decodes a failed transaction's `ChargeError` reason, if any, from the
 * diagnostic events a Soroban RPC node returns alongside a FAILED
 * `getTransaction` result. A reverted `charge_subscription` call surfaces
 * its returned contract error as an `ScVal::Error(ScError::Contract(code))`
 * inside one of these events' decoded value; `scValToNative` turns that
 * into a plain `{ type: "contract", code: <number> }` object (verified
 * against the installed stellar-sdk version), matched below the same way
 * `decodeChargeErrorReason` matches a simulation error string.
 */
export function decodeChargeErrorReasonFromDiagnostics(
  diagnosticEventsXdr: xdr.DiagnosticEvent[] | undefined
): SubscriptionChargeErrorReason | undefined {
  if (!diagnosticEventsXdr?.length) return undefined;
  for (const diagnostic of diagnosticEventsXdr) {
    try {
      const body = diagnostic.event().body().value();
      const native = scValToNative(body.data());
      let text: string;
      if (
        native &&
        typeof native === "object" &&
        "code" in native &&
        typeof (native as { code: unknown }).code === "number"
      ) {
        text = `Error(Contract, #${(native as { code: number }).code})`;
      } else {
        text = native instanceof Error ? native.message : String(native);
      }
      const reason = decodeChargeErrorReason(text);
      if (reason) return reason;
    } catch {
      // Not every diagnostic event's data decodes to something meaningful
      // (many are plain log/debug events); skip and keep scanning.
      continue;
    }
  }
  return undefined;
}

/**
 * Recovers the typed reason `recordFailure` encoded into `lastError`
 * (`"<Reason>: <message>"`), for callers (e.g. an API route or the
 * notification copy) that want to branch on it instead of re-matching text.
 * Returns `undefined` for a `lastError` that predates this encoding or was
 * never decodable in the first place.
 */
export function parseLastErrorReason(
  lastError: string | null | undefined
): SubscriptionChargeErrorReason | undefined {
  if (!lastError) return undefined;
  const prefix = lastError.split(":", 1)[0];
  return (Object.values(SubscriptionChargeErrorReason) as string[]).includes(prefix)
    ? (prefix as SubscriptionChargeErrorReason)
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The real reason behind a `withSorobanRpcServer` failure: the aggregate
 * "failed on all configured endpoints" wrapper hides the per-endpoint error
 * (e.g. "Account not found: G...") in its `cause`.
 */
function errorCauseMessage(error: unknown): string {
  const cause = (error as { cause?: unknown } | null)?.cause;
  return cause ? errorMessage(cause) : errorMessage(error);
}

/**
 * Periodically charges due recurring-donation subscriptions by calling the
 * donation contract's `charge_subscription`, signed by this backend's own
 * operational keypair — the "executor" address the contract's admin
 * authorized via `set_executor`. This is the only place the backend signs
 * and submits a Stellar transaction on its own behalf; everywhere else,
 * transactions are built and signed client-side by the end user's wallet.
 *
 * The executor key only pays fees and satisfies the contract's caller
 * check — it never custodies donor funds, since `transfer_from`'s `to` is
 * pinned inside the contract to the subscription's stored creator. A leaked
 * key can at most accelerate/replay already-approved charges, not redirect
 * them.
 *
 * Mirrors `SorobanEventListener`'s start()/stop()/setInterval() shape.
 */
export class SubscriptionExecutor {
  private keypair: Keypair | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private balanceTimer: ReturnType<typeof setInterval> | null = null;
  private wasLowBalance = false;
  private transientFailureStreaks = new Map<number, number>();
  public running = false;

  start(): void {
    const donationContractId = getDonationContractId();
    const executorSecretKey = getExecutorSecretKey();
    
    if (!donationContractId || !executorSecretKey) {
      const msg = "SubscriptionExecutor cannot start: missing DONATION_CONTRACT_ID or EXECUTOR_SECRET_KEY.";
      log("error", msg);
      throw new Error(msg);
    }
    
    if (this.timer) return;

    this.keypair = Keypair.fromSecret(executorSecretKey);
    const pollIntervalMs = getPollIntervalMs();
    const expectedIntervalMs =
      Number(process.env.SUBSCRIPTION_EXECUTOR_EXPECTED_INTERVAL_MS) || pollIntervalMs * 3;
    const balanceRefreshIntervalMs = getBalanceRefreshIntervalMs();
    executorHealth.markEnabled(expectedIntervalMs);

    // #279: make sure the executor can pay fees before the first charge is due.
    // Fire-and-forget so a slow Friendbot response doesn't delay startup; the
    // failure is logged and picked up by the next restart or health check.
    void this.ensureExecutorFunded().catch((error) => {
      log("error", "SubscriptionExecutor funding check failed", {
        error: errorMessage(error),
      });
    });

    // #670: periodically re-read the executor's XLM balance while running so
    // fee drain flips `lowBalance` (and degrades health) instead of freezing
    // at the boot-time reading forever.
    this.balanceTimer = setInterval(() => {
      void this.refreshExecutorBalance().catch((error) => {
        log("error", "SubscriptionExecutor balance refresh failed", {
          error: errorMessage(error),
        });
      });
    }, balanceRefreshIntervalMs);

    this.timer = setInterval(() => {
      void this.tick();
    }, pollIntervalMs);
    void this.tick();
    log("info", "SubscriptionExecutor started", {
      executorAddress: this.keypair.publicKey(),
      pollIntervalMs,
      expectedIntervalMs,
      balanceRefreshIntervalMs,
    });
  }

  /**
   * Ensures the executor account exists and can pay transaction fees (#279).
   *
   * On testnet/futurenet an unfunded account is funded via Friendbot —
   * otherwise a fresh deployment would sit unable to charge anything. On
   * mainnet there is deliberately no friendbot path: balance is only read and
   * reported, and a missing account is left for an operator to fund. Balance
   * is recorded on executorHealth for /health/executor.
   */
  async ensureExecutorFunded(): Promise<void> {
    const keypair = this.keypair;
    if (!keypair) return;

    const publicKey = keypair.publicKey();

    let account = await this.tryGetAccount(publicKey);
    if (!account && isTestnetLike()) {
      const friendbotUrl = `${getFriendbotUrl()}?addr=${encodeURIComponent(publicKey)}`;
      log("info", "Executor account unfunded; requesting Friendbot funding", {
        executorAddress: publicKey,
      });

      const response = await fetch(friendbotUrl, { method: "GET" });
      if (!response.ok) {
        throw new Error(`Friendbot funding failed: HTTP ${response.status}`);
      }

      account = await this.tryGetAccount(publicKey);
      if (!account) {
        throw new Error("Executor account still unfunded after the Friendbot call");
      }
      log("info", "Executor account funded via Friendbot", {
        executorAddress: publicKey,
      });
    }

    if (!account) {
      log("warn", "Executor account does not exist on-chain", {
        executorAddress: publicKey,
        network: getNetworkPassphrase(),
      });
    }

    const balanceXlm = await this.getExecutorBalanceXlm(publicKey);
    this.recordExecutorBalance(publicKey, balanceXlm);
    if (balanceXlm != null) {
      log("info", "Executor account balance", {
        executorAddress: publicKey,
        balanceXlm,
      });
    }
  }

  /**
   * Re-reads the executor account's XLM balance and updates `executorHealth`
   * (#670). On a transient RPC failure (`null`), leaves the last known balance
   * and `balanceCheckedAt` intact so operators can see staleness instead of
   * losing the previous reading.
   */
  async refreshExecutorBalance(): Promise<void> {
    const keypair = this.keypair;
    if (!keypair) return;
    if (networkReset.getState().status === "reset_detected") return;

    const publicKey = keypair.publicKey();
    const balanceXlm = await this.getExecutorBalanceXlm(publicKey);
    if (balanceXlm == null) return;

    this.recordExecutorBalance(publicKey, balanceXlm);
  }

  private recordExecutorBalance(publicKey: string, balanceXlm: string | null): void {
    executorHealth.setBalance(balanceXlm);
    if (balanceXlm == null) return;

    const thresholdXlm = getExecutorLowBalanceXlm();
    const isLow = Number(balanceXlm) < thresholdXlm;
    if (isLow && !this.wasLowBalance) {
      log("warn", "Executor XLM balance is below low-balance threshold", {
        executorAddress: publicKey,
        balanceXlm,
        thresholdXlm,
      });
      Sentry.captureMessage("Executor XLM balance is below low-balance threshold", {
        level: "warning",
        extra: { executorAddress: publicKey, balanceXlm, thresholdXlm },
      });
    }
    this.wasLowBalance = isLow;
  }

  /**
   * Returns the account, or null when the account simply does not exist.
   * Transport/RPC errors are rethrown: only a definitive "account not found"
   * should trigger a Friendbot request, so a transient outage never mints a
   * new funding call.
   */
  private async tryGetAccount(address: string): Promise<Account | null> {
    try {
      return await withSorobanRpcServer("getAccount", (server) => server.getAccount(address), {
        retries: 0,
      });
    } catch (error) {
      if (/account not found/i.test(errorCauseMessage(error))) return null;
      throw error;
    }
  }

  private async getExecutorBalanceXlm(address: string): Promise<string | null> {
    try {
      return await getAccountBalanceXlm(address);
    } catch (error) {
      log("warn", "Could not read executor balance", {
        executorAddress: address,
        error: errorMessage(error),
      });
      return null;
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.balanceTimer) {
      clearInterval(this.balanceTimer);
      this.balanceTimer = null;
    }
    this.wasLowBalance = false;
    this.transientFailureStreaks.clear();
  }

  /**
   * Runs one pass over every due subscription. Public so tests can drive it.
   *
   * Safe to run on several backend instances at once (#394): each due
   * subscription is claimed atomically before it is charged, so overlapping
   * ticks — a Railway scale-up, a rolling deploy, or a developer's local
   * backend sharing the database — submit exactly one charge per due
   * subscription. `this.running` only prevents overlap within one process.
   */
  async tick(): Promise<void> {
    if (this.running) return;
    // #278: a detected testnet reset invalidates every cached on-chain ID, so
    // charging would only produce misleading failures. The listener is paused
    // too; this guard covers a tick already in flight when detection fires.
    if (networkReset.getState().status === "reset_detected") {
      log("warn", "SubscriptionExecutor tick skipped: network reset detected");
      return;
    }
    this.running = true;
    executorHealth.runStarted();
    let ok = false;
    let runError: string | undefined;
    try {
      const due = await prisma.subscription.findMany({
        where: { active: true, nextChargeAt: { lte: new Date() } },
      });

      log("info", "SubscriptionExecutor tick started", { dueCount: due.length });

      // Use a bounded concurrency (e.g., 5) to process charges concurrently
      // without overloading the RPC or database.
      const CONCURRENCY_LIMIT = 5;
      
      const processSubscription = async (subscription: Subscription) => {
        // #394: another instance may have charged or claimed this
        // subscription between our findMany and this claim attempt. Claiming
        // is a single conditional UPDATE, so exactly one instance wins.
        let claimed = false;
        try {
          claimed = await this.claim(subscription);
        } catch (error) {
          log("error", "SubscriptionExecutor claim failed", {
            subscriptionId: subscription.id,
            error: (error as Error).message,
          });
          return;
        }

        if (!claimed) {
          log("info", "SubscriptionExecutor skipped claimed subscription", {
            subscriptionId: subscription.id,
          });
          return;
        }

        try {
          await this.charge(subscription);
        } catch (error) {
          const errorMessage = (error as Error).message;
          log("error", "SubscriptionExecutor charge failed", {
            subscriptionId: subscription.id,
            creatorId: subscription.creatorId,
            supporterAddress: subscription.supporterAddress,
            amount: subscription.amount,
            token: subscription.token,
            error: errorMessage,
          });
        } finally {
          // Always release, on success and failure alike, so the next tick
          // (here or on another instance) can retry or see the new
          // nextChargeAt. A crash instead leaves the claim to expire.
          await this.releaseClaim(subscription.id);
        }
      };

      const chunks = [];
      for (let i = 0; i < due.length; i += CONCURRENCY_LIMIT) {
        chunks.push(due.slice(i, i + CONCURRENCY_LIMIT));
      }

      for (const chunk of chunks) {
        await Promise.all(chunk.map(processSubscription));
      }

      ok = true;
    } catch (error) {
      runError = (error as Error).message;
      log("error", "SubscriptionExecutor tick failed", { error: runError });
    } finally {
      this.running = false;
      executorHealth.runFinished(ok, runError);
    }
  }

  /**
   * Atomically claims one due subscription for this instance (#394).
   *
   * The conditional `updateMany` is the cross-instance lock: it only matches
   * while the subscription is still active and due and is either unclaimed or
   * holds a claim older than the TTL, and it reports how many rows it
   * changed. Outside a transaction, Postgres serialises the competing UPDATEs
   * on the row, so exactly one instance gets `count === 1` and the others get
   * `count === 0`. A claim abandoned by a crashed instance expires after
   * `SUBSCRIPTION_EXECUTOR_CLAIM_TTL_MS`, after which a later tick takes it
   * over.
   */
  private async claim(subscription: Subscription): Promise<boolean> {
    const now = new Date();
    const expiredBefore = new Date(now.getTime() - getClaimTtlMs());

    const { count } = await prisma.subscription.updateMany({
      where: {
        id: subscription.id,
        active: true,
        nextChargeAt: { lte: now },
        OR: [{ claimedAt: null }, { claimedAt: { lt: expiredBefore } }],
      },
      data: { claimedAt: now, claimedBy: EXECUTOR_INSTANCE_ID },
    });

    return count === 1;
  }

  /**
   * Releases this instance's claim on a subscription. Scoped by `claimedBy` so
   * an instance whose claim already expired and was taken over cannot clear
   * the new owner's claim. A failed release is only logged: the TTL still
   * recovers the subscription, so it must not fail the tick.
   */
  private async releaseClaim(subscriptionId: number): Promise<void> {
    try {
      await prisma.subscription.updateMany({
        where: { id: subscriptionId, claimedBy: EXECUTOR_INSTANCE_ID },
        data: { claimedAt: null, claimedBy: null },
      });
    } catch (error) {
      log("error", "SubscriptionExecutor failed to release claim", {
        subscriptionId,
        error: (error as Error).message,
      });
    }
  }

  private async charge(subscription: Subscription): Promise<void> {
    let hash: string;
    try {
      hash = await this.submitCharge(subscription);
    } catch (error) {
      // #279, #669: distinguish executor-side / transient RPC infrastructure
      // failures from genuine contract-level rejections. Only contract-level
      // rejections should increment failureCount, notify the supporter, or
      // deactivate the subscription.
      const message = errorMessage(error);
      const cause = errorCauseMessage(error);
      if (!isContractChargeRejection(error) || isExecutorSideChargeError(error)) {
        await this.recordExecutorSideFailure(subscription, cause);
        return;
      }
      // #283: distinguish InsufficientAllowance ("re-approve") from
      // InsufficientBalance ("top up") instead of collapsing both into the
      // same generic "failed on-chain" string, decoded from whichever of
      // `message`/`cause` carries the contract's `Error(Contract, #N)`
      // marker (a simulation-time rejection surfaces it directly in
      // `message`; an on-chain revert's is appended by `confirm()` above).
      const reason = decodeChargeErrorReason(message) ?? decodeChargeErrorReason(cause);
      await this.recordFailure(subscription, message, reason);
      return;
    }

    this.transientFailureStreaks.delete(subscription.id);

    const nextChargeAt = new Date(Date.now() + subscription.intervalSecs * 1000);
    const onChainEventId = `${hash}:0:0`;
    const reachedGoals = await prisma.$transaction(async (client) => {
      await client.donation.upsert({
        where: {
          transactionHash_operationIndex_eventIndex: {
            transactionHash: hash,
            operationIndex: 0,
            eventIndex: 0,
          },
        },
        update: {},
        create: {
          creatorId: subscription.creatorId,
          senderAddress: subscription.supporterAddress,
          amount: subscription.amount,
          currency: subscription.token,
          message: "Recurring donation",
          transactionHash: hash,
          onChainEventId,
          operationIndex: 0,
          eventIndex: 0,
          verified: true,
        },
      });
      await client.subscription.update({
        where: { id: subscription.id },
        data: {
          nextChargeAt,
          lastChargeTxHash: hash,
          lastChargedAt: new Date(),
          lastError: null,
          failureCount: 0,
          failureNotifiedAt: null,
        },
      });
      // A recurring donation applies to goal progress the same way a
      // one-off donation does (see goalService.ts's applyDonationToGoals).
      return applyDonationToGoals(client, subscription.creatorId, subscription.token, toAmount(subscription.amount));
    });
    executorHealth.recordCharge(subscription.id, "success");

    log("info", "SubscriptionExecutor charge succeeded", {
      subscriptionId: subscription.id,
      creatorId: subscription.creatorId,
      supporterAddress: subscription.supporterAddress,
      amount: subscription.amount,
      token: subscription.token,
      transactionHash: hash,
      nextChargeAt: nextChargeAt.toISOString(),
    });

    // The charge already settled on-chain and is recorded; a mail outage
    // must not make it look failed (or get it retried), so just log.
    try {
      await notifySubscriptionRenewed(subscription, hash, nextChargeAt);
    } catch (error) {
      log("error", "SubscriptionExecutor renewal email failed", {
        subscriptionId: subscription.id,
        error: (error as Error).message,
      });
    }
    await notifyGoalsReached(reachedGoals);
  }

  /**
   * Records an executor-side or transient RPC/infrastructure failure (unfunded
   * account, insufficient fee, RPC outage, timeout) without penalizing the
   * subscriber (#279, #669). The subscription keeps its failureCount and stays
   * active, while `nextChargeAt` is pushed forward with exponential backoff so
   * an outage doesn't hammer the RPC on every tick.
   */
  private async recordExecutorSideFailure(
    subscription: Subscription,
    message: string
  ): Promise<void> {
    const streak = (this.transientFailureStreaks.get(subscription.id) ?? 0) + 1;
    this.transientFailureStreaks.set(subscription.id, streak);
    const backoffMs = computeChargeBackoffMs(streak);
    const nextChargeAt = new Date(Date.now() + backoffMs);

    log("error", "SubscriptionExecutor charge skipped: executor-side error", {
      subscriptionId: subscription.id,
      creatorId: subscription.creatorId,
      supporterAddress: subscription.supporterAddress,
      amount: subscription.amount,
      token: subscription.token,
      error: message,
      transientStreak: streak,
      backoffMs,
      nextChargeAt: nextChargeAt.toISOString(),
    });

    Sentry.captureException(new Error(`Executor-side charge error: ${message}`), {
      tags: {
        subscriptionId: String(subscription.id),
        executorSide: "true",
      },
    });

    executorHealth.recordCharge(subscription.id, "failure", message);

    // Deliberately no failureCount increment, no deactivation, no supporter
    // email: the failure is the backend's or RPC's, not the subscriber's.
    await prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        lastError: message,
        nextChargeAt,
      },
    });
  }

  private async recordFailure(
    subscription: Subscription,
    message: string,
    reason?: SubscriptionChargeErrorReason
  ): Promise<void> {
    this.transientFailureStreaks.delete(subscription.id);
    const failureCount = (subscription.failureCount ?? 0) + 1;
    const maxAttempts = MAX_CONTRACT_FAILURE_ATTEMPTS;
    const shouldDeactivate = failureCount >= maxAttempts;
    const backoffMs = shouldDeactivate ? 0 : computeChargeBackoffMs(failureCount);
    const nextChargeAt = shouldDeactivate ? undefined : new Date(Date.now() + backoffMs);
    // Stored as "<Reason>: <message>" when decoded, so `lastError` stays a
    // single human-readable string (shown as-is in notifications/UI) while
    // still letting callers that need the typed reason extract it with
    // `parseLastErrorReason` instead of re-matching the raw message.
    const storedError = reason ? `${reason}: ${message}` : message;

    log("error", "SubscriptionExecutor charge failed", {
      subscriptionId: subscription.id,
      creatorId: subscription.creatorId,
      supporterAddress: subscription.supporterAddress,
      amount: subscription.amount,
      token: subscription.token,
      error: message,
      reason,
      failureCount,
      shouldDeactivate,
      ...(backoffMs > 0 ? { backoffMs, nextChargeAt: nextChargeAt?.toISOString() } : {}),
    });

    // Report to Sentry with full context for debugging
    Sentry.captureException(new Error(`Subscription charge failed: ${message}`), {
      tags: {
        subscriptionId: String(subscription.id),
        creatorId: String(subscription.creatorId),
      },
      extra: {
        supporterAddress: subscription.supporterAddress,
        amount: subscription.amount,
        token: subscription.token,
        intervalSecs: subscription.intervalSecs,
        nextChargeAt: subscription.nextChargeAt?.toISOString(),
      },
    });

    executorHealth.recordCharge(subscription.id, "failure", message);

    // Email once per failure streak: a supporter shouldn't get a new email on
    // every retry for the same problem.
    let notified = false;
    if (!subscription.failureNotifiedAt) {
      try {
        notified = await notifySubscriptionPaymentFailed(subscription, message);
      } catch (error) {
        log("error", "SubscriptionExecutor payment-failure email failed", {
          subscriptionId: subscription.id,
          error: (error as Error).message,
        });
      }
    }

    // Record the contract-level failure and increment failureCount. If the
    // streak reaches maxAttempts, mark active = false; otherwise back off
    // nextChargeAt instead of retrying on the very next tick.
    await prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        lastError: storedError,
        failureCount,
        ...(shouldDeactivate ? { active: false } : { nextChargeAt }),
        ...(notified ? { failureNotifiedAt: new Date() } : {}),
      },
    });
  }

  /**
   * Builds, signs, and submits `charge_subscription` for one subscription,
   * resolving with the confirmed transaction hash.
   */
  protected async submitCharge(subscription: Subscription): Promise<string> {
    const keypair = this.keypair!;
    const contractId = getDonationContractId();
    if (!contractId) {
      throw new Error("Donation contract is not configured");
    }

    const account = await withSorobanRpcServer("getAccount", (server) =>
      server.getAccount(keypair.publicKey())
    );
    const contract = new Contract(contractId);

    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: getNetworkPassphrase(),
    })
      .addOperation(
        contract.call(
          "charge_subscription",
          nativeToScVal(keypair.publicKey(), { type: "address" }),
          nativeToScVal(BigInt(subscription.onChainId), { type: "u64" })
        )
      )
      .setTimeout(60)
      .build();

    const prepared = await withSorobanRpcServer("prepareTransaction", (server) =>
      server.prepareTransaction(tx)
    );
    prepared.sign(keypair);

    // The same signed XDR is submitted to each endpoint. A timeout can happen
    // after the network accepted the transaction, so a fallback must never
    // rebuild (and potentially re-sequence) the transaction.
    const transactionHash = prepared.hash().toString("hex");
    try {
      const sendResult = await withSorobanRpcServer("sendTransaction", (server) =>
        server.sendTransaction(prepared)
      );
      return this.confirm(sendResult.hash || transactionHash);
    } catch (error) {
      // All endpoints may have timed out after accepting the transaction. Try
      // the locally computable hash before reporting a failure and retrying the
      // charge on the next executor tick.
      try {
        await this.confirm(transactionHash);
        return transactionHash;
      } catch {
        throw error;
      }
    }
  }

  private async confirm(hash: string): Promise<string> {
    // Soroban RPC calls already retry transient failures internally (see
    // services/retry.ts), so this loop only handles the normal case of a
    // transaction that is submitted but not yet included in a ledger. The
    // poll interval grows between attempts so a slow inclusion doesn't turn
    // into a tight loop against the provider, while the overall confirmation
    // window stays bounded at ~30s.
    const POLL_INTERVAL_MS = 1_000;
    const MAX_POLL_INTERVAL_MS = 8_000;
    const MAX_WAIT_MS = 30_000;
    const startedAt = Date.now();
    let intervalMs = POLL_INTERVAL_MS;

    for (;;) {
      const result = await withSorobanRpcServer("getTransaction", (server) =>
        server.getTransaction(hash)
      );
      if (result.status === "SUCCESS") return hash;
      if (result.status === "FAILED") {
        const reason = decodeChargeErrorReasonFromDiagnostics(result.diagnosticEventsXdr);
        const suffix = reason
          ? ` (Error(Contract, #${REASON_TO_CONTRACT_ERROR_CODE[reason]}))`
          : "";
        throw new Error(`Transaction ${hash} failed on-chain${suffix}`);
      }

      const elapsed = Date.now() - startedAt;
      if (elapsed + intervalMs >= MAX_WAIT_MS) break;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      intervalMs = Math.min(intervalMs * 2, MAX_POLL_INTERVAL_MS);
    }

    throw new Error(`Transaction ${hash} did not confirm within 30s`);
  }
}

export const subscriptionExecutor = new SubscriptionExecutor();
