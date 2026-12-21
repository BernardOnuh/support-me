jest.mock("../../prisma", () => ({
  __esModule: true,
  default: {
    user: { findUnique: jest.fn() },
  },
}));

import { createServer, IncomingMessage } from "http";
import { Socket } from "net";
import request from "supertest";
import app from "../../app";
import prisma from "../../prisma";
import { eventBus, DONATION_EVENT, DonationEvent } from "../../services/eventBus";
import {
  endActiveEventsStreams,
  getActiveEventsConnectionCounts,
  resetEventsConnections,
  setEventsConnectionLimits,
} from "../../routes/events";
import { generateToken, clearDeletedAtCache } from "../../middleware/auth";

const mockedPrisma = prisma as unknown as { user: { findUnique: jest.Mock } };

/**
 * An SSE connection never completes, so a normal `await request(app).get(...)`
 * would hang until the test times out. This opens the stream without awaiting
 * it, resolves once response headers have arrived, collects the chunks written
 * by the route, and hands back an abort handle.
 */
function openStream(pathOrQuery = "/api/events", headersMap: Record<string, string> = {}) {
  const url = pathOrQuery.startsWith("/") ? pathOrQuery : `/api/events${pathOrQuery}`;
  const chunks: string[] = [];
  let status = 0;
  let headers: Record<string, string> = {};
  let onHeaders: () => void;
  let socket: Socket | undefined;
  let rawBody = "";
  let ended = false;
  const headersArrived = new Promise<void>((resolve) => {
    onHeaders = resolve;
  });

  // buffer(false) hands back the raw IncomingMessage so the stream can stay
  // open, which is what a real EventSource sees.
  // Own the test listener explicitly: aborting before response headers can
  // skip Supertest's automatic server close callback.
  const server = createServer(app);
  let pending = request(server)
    .get(url)
    .set("Accept", "text/event-stream")
    .buffer(false);

  for (const [k, v] of Object.entries(headersMap)) {
    pending = pending.set(k, v);
  }

  pending.on("response", (res: IncomingMessage) => {
    status = res.statusCode ?? 0;
    headers = res.headers as Record<string, string>;
    socket = res.socket;
    onHeaders();
    res.on("data", (chunk: Buffer) => {
      chunks.push(chunk.toString());
      rawBody += chunk.toString();
    });
    res.on("end", () => {
      ended = true;
    });
    // Tearing the socket down surfaces an ECONNRESET on the raw response.
    // That is the expected consequence of closing an open stream, not a
    // failure, so it must not become an unhandled 'error' event.
    res.on("error", () => undefined);
  });
  // Tearing down a long-lived stream is expected here, so swallow the
  // resulting "aborted" error rather than letting it fail a later test.
  pending.on("error", () => undefined);
  pending.end(() => undefined);

  return {
    chunks,
    ready: headersArrived,
    get status() {
      return status;
    },
    get headers() {
      return headers;
    },
    get body() {
      try {
        return JSON.parse(rawBody);
      } catch {
        return rawBody;
      }
    },
    get ended() {
      return ended;
    },
    close: () => {
      socket?.destroy();
      pending.abort();
      server.close();
    },
  };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await delay(10);
  }
  throw new Error("Timed out waiting for stream lifecycle");
}

function deferredLookup() {
  let resolve!: (value: { deletedAt: null }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ deletedAt: null }>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  mockedPrisma.user.findUnique.mockReturnValueOnce(promise);
  return { resolve: () => resolve({ deletedAt: null }), reject: () => reject(new Error("Database unavailable")) };
}

describe("GET /api/events", () => {
  const open: { close: () => void }[] = [];

  const connect = async (pathOrQuery = "/api/events", headersMap: Record<string, string> = {}) => {
    const stream = openStream(pathOrQuery, headersMap);
    open.push(stream);
    await stream.ready;
    return stream;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockedPrisma.user.findUnique.mockResolvedValue({ deletedAt: null });
    clearDeletedAtCache();
  });

  afterEach(() => {
    // Abort any stream a failing test left open, so its 30s heartbeat
    // interval can't keep the process alive.
    for (const stream of open.splice(0)) stream.close();
    endActiveEventsStreams();
    eventBus.removeAllListeners();
    resetEventsConnections();
    clearDeletedAtCache();
  });

  it("returns SSE headers and accepts connections", async () => {
    const stream = await connect();

    expect(stream.status).toBe(200);
    expect(stream.headers["content-type"]).toContain("text/event-stream");
    expect(stream.headers["cache-control"]).toBe("no-cache");
    expect(stream.headers["connection"]).toContain("keep-alive");
  });

  it.each(["resolve", "reject"] as const)(
    "does not reserve or leak a slot when an aborted auth lookup later %ss",
    async (settle) => {
      const live = await connect();
      const lookup = deferredLookup();
      const pending = openStream("/api/events", {
        authorization: `Bearer ${generateToken(665, "GCREATOR")}`,
      });
      open.push(pending);
      await waitFor(() => mockedPrisma.user.findUnique.mock.calls.length === 1);
      expect(getActiveEventsConnectionCounts().global).toBe(1);
      expect([...getActiveEventsConnectionCounts().ips.values()]).toEqual([1]);

      pending.close();
      await delay(30);
      lookup[settle]();
      await delay(30);
      expect(pending.status).toBe(0);
      expect(getActiveEventsConnectionCounts().global).toBe(1);
      expect([...getActiveEventsConnectionCounts().ips.values()]).toEqual([1]);
      expect(eventBus.listenerCount(DONATION_EVENT)).toBe(1);

      live.close();
      await waitFor(() => getActiveEventsConnectionCounts().global === 0);
      endActiveEventsStreams();
      expect(getActiveEventsConnectionCounts().ips.size).toBe(0);
      expect(eventBus.listenerCount(DONATION_EVENT)).toBe(0);
    },
  );

  it.each(["authorization", "cookie"])(
    "keeps a rejected %s account lookup public and releases its eventual stream slot",
    async (header) => {
      const lookup = deferredLookup();
      const token = generateToken(666, "GCREATOR");
      const stream = openStream("?creator=GCREATOR", {
        [header]: header === "cookie" ? `token=${token}` : `Bearer ${token}`,
      });
      open.push(stream);
      await waitFor(() => mockedPrisma.user.findUnique.mock.calls.length === 1);
      expect(getActiveEventsConnectionCounts().global).toBe(0);
      expect(getActiveEventsConnectionCounts().ips.size).toBe(0);
      lookup.reject();
      await stream.ready;
      expect(stream.status).toBe(200);
      expect(getActiveEventsConnectionCounts().global).toBe(1);

      eventBus.emit(DONATION_EVENT, { creator: "GCREATOR", memo: "private", txHash: "failed-lookup" });
      await waitFor(() => stream.chunks.some((chunk) => chunk.includes("failed-lookup")));
      expect(stream.chunks.join("")).not.toContain("private");
      stream.close();
      await waitFor(() => getActiveEventsConnectionCounts().global === 0);
      expect(getActiveEventsConnectionCounts().ips.size).toBe(0);
      expect(eventBus.listenerCount(DONATION_EVENT)).toBe(0);
    },
  );

  it.each(["global", "ip"] as const)("rechecks the %s cap after pending authentication", async (limit) => {
    setEventsConnectionLimits({ [limit]: 1 });
    const lookup = deferredLookup();
    const pending = openStream("/api/events", {
      authorization: `Bearer ${generateToken(667, "GCREATOR")}`,
    });
    open.push(pending);
    await waitFor(() => mockedPrisma.user.findUnique.mock.calls.length === 1);
    expect(getActiveEventsConnectionCounts().global).toBe(0);
    const live = await connect();
    lookup.resolve();
    await pending.ready;
    expect(pending.status).toBe(429);
    expect(pending.headers["retry-after"]).toBe("30");
    expect(getActiveEventsConnectionCounts().global).toBe(1);
    expect([...getActiveEventsConnectionCounts().ips.values()]).toEqual([1]);
    expect(eventBus.listenerCount(DONATION_EVENT)).toBe(1);
    live.close();
    await waitFor(() => getActiveEventsConnectionCounts().global === 0);
    expect(getActiveEventsConnectionCounts().ips.size).toBe(0);
  });

  it("delivers donation events with private fields stripped on the public stream (#370)", async () => {
    const mockDonationEvent: DonationEvent = {
      donor: "GA7D5LDGFABXNYEO6LZVMTWK5JWEPTODCLYZ7TG4XDZRKKXP6OS5K5JW",
      creator: "GABC123DEF456GHI789JKL012MNO345PQR678STU901VWX234YZ",
      amount: "50000000", // 5 XLM in stroops
      memo: "Test donation message",
      timestamp: Date.now(),
      ledger: 12345,
      txHash: "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v2w3x4y5z6",
    };

    const stream = await connect();
    eventBus.emit(DONATION_EVENT, mockDonationEvent);
    await delay(50);

    const eventData = stream.chunks.find((c) => c.includes("event: donation"));
    expect(eventData).toBeDefined();

    // Parse the SSE format
    const lines = eventData?.split("\n") || [];
    const eventLine = lines.find((l) => l.startsWith("event:"));
    const dataLine = lines.find((l) => l.startsWith("data:"));

    expect(eventLine).toBe("event: donation");
    expect(dataLine).toBeDefined();

    // Parse the JSON data: public stream omits memo
    const parsedData = JSON.parse(dataLine?.replace("data: ", "") || "{}");
    const { memo: _memo, ...expectedWithoutMemo } = mockDonationEvent;
    expect(parsedData).toEqual(expectedWithoutMemo);
    expect(parsedData.memo).toBeUndefined();
  });

  it("handles multiple concurrent SSE connections", async () => {
    const mockDonationEvent: DonationEvent = {
      donor: "GA7D5LDGFABXNYEO6LZVMTWK5JWEPTODCLYZ7TG4XDZRKKXP6OS5K5JW",
      creator: "GABC123DEF456GHI789JKL012MNO345PQR678STU901VWX234YZ",
      amount: "100000000",
      memo: "Concurrent test",
      timestamp: Date.now(),
      ledger: 12346,
      txHash: "z9y8x7w6v5u4t3s2r1q0p9o8n7m6l5k4j3i2h1g0f9e8d7c6b5a4",
    };

    const conn1 = await connect();
    const conn2 = await connect();
    const conn3 = await connect();

    // Emit a single event
    eventBus.emit(DONATION_EVENT, mockDonationEvent);
    await delay(50);

    // All connections should have received the event
    for (const conn of [conn1, conn2, conn3]) {
      const eventData = conn.chunks.find((c) => c.includes("event: donation"));
      expect(eventData).toBeDefined();
    }
  });

  it("handles client disconnect and reconnect", async () => {
    const mockDonationEvent1: DonationEvent = {
      donor: "GA7D5LDGFABXNYEO6LZVMTWK5JWEPTODCLYZ7TG4XDZRKKXP6OS5K5JW",
      creator: "GABC123DEF456GHI789JKL012MNO345PQR678STU901VWX234YZ",
      amount: "25000000",
      memo: "Before disconnect",
      timestamp: Date.now(),
      ledger: 12347,
      txHash: "a1b2c3d4e5f6",
    };

    const mockDonationEvent2: DonationEvent = {
      donor: "GA7D5LDGFABXNYEO6LZVMTWK5JWEPTODCLYZ7TG4XDZRKKXP6OS5K5JW",
      creator: "GABC123DEF456GHI789JKL012MNO345PQR678STU901VWX234YZ",
      amount: "75000000",
      memo: "After reconnect",
      timestamp: Date.now() + 1000,
      ledger: 12348,
      txHash: "f6e5d4c3b2a1",
    };

    const first = await connect();
    eventBus.emit(DONATION_EVENT, mockDonationEvent1);
    await delay(50);

    first.close();
    await delay(50);

    // The disconnected stream must stop receiving events...
    const beforeCount = first.chunks.length;
    eventBus.emit(DONATION_EVENT, mockDonationEvent2);
    await delay(50);
    expect(first.chunks.length).toBe(beforeCount);

    // ...and a fresh connection picks events up again.
    const second = await connect();
    eventBus.emit(DONATION_EVENT, mockDonationEvent2);
    await delay(50);

    const event2Data = second.chunks.find((c) => c.includes("event: donation"));
    expect(event2Data).toBeDefined();

    const lines = event2Data?.split("\n") || [];
    const dataLine = lines.find((l) => l.startsWith("data:"));
    const parsedData = JSON.parse(dataLine?.replace("data: ", "") || "{}");
    expect(parsedData.memo).toBeUndefined();
    expect(parsedData.txHash).toBe(mockDonationEvent2.txHash);
  });

  it("keeps the connection open instead of ending it", async () => {
    const stream = await connect();
    await delay(50);

    expect(stream.status).toBe(200);
    expect(stream.chunks).toHaveLength(0);
  });

  it("ends active streams cleanly when shutdown begins", async () => {
    const stream = await connect();

    endActiveEventsStreams();
    await delay(50);

    expect(stream.ended).toBe(true);
  });

  it("cleans up event listeners on connection close", async () => {
    const initialListenerCount = eventBus.listenerCount(DONATION_EVENT);

    const stream = await connect();

    // Listener should be added
    expect(eventBus.listenerCount(DONATION_EVENT)).toBe(initialListenerCount + 1);

    // Close connection
    stream.close();
    await delay(50);

    // Listener should be removed
    expect(eventBus.listenerCount(DONATION_EVENT)).toBe(initialListenerCount);
  });

  it("filters events by ?creator= so a client subscribed to creator A never receives creator B's events (#370)", async () => {
    const creatorA = "GCREATORAAAAAAA11111111111111111111111111111111111111111";
    const creatorB = "GCREATORBBBBBBB22222222222222222222222222222222222222222";

    const streamA = await connect(`?creator=${creatorA}`);

    // Emit event for creator B
    eventBus.emit(DONATION_EVENT, {
      donor: "GDONOR",
      creator: creatorB,
      amount: "1000",
      memo: "Memo B",
      timestamp: Date.now(),
      ledger: 100,
      txHash: "tx-b",
    });
    await delay(50);

    // Stream A should NOT have received creator B's event
    expect(streamA.chunks.find((c) => c.includes("tx-b"))).toBeUndefined();

    // Emit event for creator A
    eventBus.emit(DONATION_EVENT, {
      donor: "GDONOR",
      creator: creatorA,
      amount: "2000",
      memo: "Memo A",
      timestamp: Date.now(),
      ledger: 101,
      txHash: "tx-a",
    });
    await delay(50);

    // Stream A SHOULD have received creator A's event
    const eventA = streamA.chunks.find((c) => c.includes("tx-a"));
    expect(eventA).toBeDefined();
  });

  it("includes private fields (memo) when authenticated as the creator via Authorization header (#370, #495)", async () => {
    const creatorWallet = "GCREATORAUTH111111111111111111111111111111111111111111";
    const token = generateToken(42, creatorWallet);

    const stream = await connect(`?creator=${creatorWallet}`, {
      authorization: `Bearer ${token}`,
    });

    eventBus.emit(DONATION_EVENT, {
      donor: "GDONOR",
      creator: creatorWallet,
      amount: "5000",
      memo: "Secret memo for creator",
      timestamp: Date.now(),
      ledger: 200,
      txHash: "tx-auth",
    });
    await delay(50);

    const eventData = stream.chunks.find((c) => c.includes("tx-auth"));
    expect(eventData).toBeDefined();
    const lines = eventData?.split("\n") || [];
    const dataLine = lines.find((l) => l.startsWith("data:"));
    const parsed = JSON.parse(dataLine?.replace("data: ", "") || "{}");
    expect(parsed.memo).toBe("Secret memo for creator");
  });

  it("includes private fields (memo) when authenticated as the creator via httpOnly cookie (#495)", async () => {
    const creatorWallet = "GCREATORCOOKIE1111111111111111111111111111111111111111";
    const token = generateToken(43, creatorWallet);

    const stream = await connect(`?creator=${creatorWallet}`, {
      cookie: `token=${token}`,
    });

    eventBus.emit(DONATION_EVENT, {
      donor: "GDONOR",
      creator: creatorWallet,
      amount: "5000",
      memo: "Secret memo for cookie creator",
      timestamp: Date.now(),
      ledger: 200,
      txHash: "tx-cookie-auth",
    });
    await delay(50);

    const eventData = stream.chunks.find((c) => c.includes("tx-cookie-auth"));
    expect(eventData).toBeDefined();
    const lines = eventData?.split("\n") || [];
    const dataLine = lines.find((l) => l.startsWith("data:"));
    const parsed = JSON.parse(dataLine?.replace("data: ", "") || "{}");
    expect(parsed.memo).toBe("Secret memo for cookie creator");
  });

  it("ignores session token in ?token= query parameter and strips private fields (#495)", async () => {
    const creatorWallet = "GCREATORQUERY11111111111111111111111111111111111111111";
    const token = generateToken(44, creatorWallet);

    const stream = await connect(`?creator=${creatorWallet}&token=${token}`);

    eventBus.emit(DONATION_EVENT, {
      donor: "GDONOR",
      creator: creatorWallet,
      amount: "5000",
      memo: "Secret memo for query token",
      timestamp: Date.now(),
      ledger: 200,
      txHash: "tx-query-token",
    });
    await delay(50);

    const eventData = stream.chunks.find((c) => c.includes("tx-query-token"));
    expect(eventData).toBeDefined();
    const lines = eventData?.split("\n") || [];
    const dataLine = lines.find((l) => l.startsWith("data:"));
    const parsed = JSON.parse(dataLine?.replace("data: ", "") || "{}");
    expect(parsed.memo).toBeUndefined();
  });

  it("prevents a soft-deleted account from opening an authenticated stream via Authorization header (#495)", async () => {
    const creatorWallet = "GCREATORDELETED111111111111111111111111111111111111111";
    const token = generateToken(45, creatorWallet);
    mockedPrisma.user.findUnique.mockResolvedValue({ deletedAt: new Date() });

    const stream = await connect(`?creator=${creatorWallet}`, {
      authorization: `Bearer ${token}`,
    });

    eventBus.emit(DONATION_EVENT, {
      donor: "GDONOR",
      creator: creatorWallet,
      amount: "5000",
      memo: "Secret memo should be stripped for deleted user",
      timestamp: Date.now(),
      ledger: 200,
      txHash: "tx-deleted-auth",
    });
    await delay(50);

    const eventData = stream.chunks.find((c) => c.includes("tx-deleted-auth"));
    expect(eventData).toBeDefined();
    const lines = eventData?.split("\n") || [];
    const dataLine = lines.find((l) => l.startsWith("data:"));
    const parsed = JSON.parse(dataLine?.replace("data: ", "") || "{}");
    expect(parsed.memo).toBeUndefined();
  });

  it("prevents a soft-deleted account from opening an authenticated stream via cookie (#495)", async () => {
    const creatorWallet = "GCREATORDELETEDCOOKIE111111111111111111111111111111111";
    const token = generateToken(46, creatorWallet);
    mockedPrisma.user.findUnique.mockResolvedValue({ deletedAt: new Date() });

    const stream = await connect(`?creator=${creatorWallet}`, {
      cookie: `token=${token}`,
    });

    eventBus.emit(DONATION_EVENT, {
      donor: "GDONOR",
      creator: creatorWallet,
      amount: "5000",
      memo: "Secret memo should be stripped for deleted cookie user",
      timestamp: Date.now(),
      ledger: 200,
      txHash: "tx-deleted-cookie",
    });
    await delay(50);

    const eventData = stream.chunks.find((c) => c.includes("tx-deleted-cookie"));
    expect(eventData).toBeDefined();
    const lines = eventData?.split("\n") || [];
    const dataLine = lines.find((l) => l.startsWith("data:"));
    const parsed = JSON.parse(dataLine?.replace("data: ", "") || "{}");
    expect(parsed.memo).toBeUndefined();
  });

  it("refuses connections beyond the connection cap with 429 (#370)", async () => {
    setEventsConnectionLimits({ ip: 2 });

    const conn1 = await connect();
    expect(conn1.status).toBe(200);

    const conn2 = await connect();
    expect(conn2.status).toBe(200);

    // A refused request completes normally, so fetch it as a regular
    // buffered response instead of a stream.
    const refused = await request(app).get("/api/events").set("Accept", "text/event-stream");
    expect(refused.status).toBe(429);
    expect(refused.headers["retry-after"]).toBe("30");
    expect(refused.body.code).toBe("TOO_MANY_REQUESTS");
  });
});
