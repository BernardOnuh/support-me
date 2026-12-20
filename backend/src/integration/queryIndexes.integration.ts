import prisma from "../prisma";
import { sendEmail } from "../services/email/mailer";

async function explainWithIndexScan(sql: string): Promise<string> {
  return prisma.$transaction(async (tx) => {
    // Small test tables otherwise prefer Seq Scan on cost alone. Disabling
    // sequential scans locally proves Postgres has a matching index and can
    // satisfy the predicate and sort order with an index scan.
    await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
    const rows = await tx.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(`EXPLAIN ${sql}`);
    return rows.map((row) => row["QUERY PLAN"]).join("\n");
  });
}

describe("public query and email suppression indexes (#671, #672)", () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.RESEND_API_KEY;

  beforeAll(async () => {
    const schema = process.env.INTEGRATION_SCHEMA;
    if (!schema || !/^integration_[a-f0-9]{32}$/.test(schema)) {
      throw new Error("Use npm run test:integration to create an isolated schema");
    }
    const configuredSchema = new URL(process.env.DATABASE_URL!).searchParams.get("schema");
    if (configuredSchema !== schema) {
      throw new Error("Refusing to truncate outside the integration schema");
    }

    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "${schema}"."User", "${schema}"."Creator", "${schema}"."Donation", ` +
        `"${schema}"."EmailEvent" RESTART IDENTITY CASCADE`
    );

    const creatorCount = 200;
    await prisma.user.createMany({
      data: Array.from({ length: creatorCount }, (_, i) => ({
        walletAddress: `GINDEXUSER${String(i).padStart(46, "0")}`,
      })),
    });
    const users = await prisma.user.findMany({
      select: { id: true },
      orderBy: { id: "asc" },
    });

    const baseTime = Date.UTC(2026, 0, 1);

    await prisma.creator.createMany({
      data: users.map((user, i) => ({
        userId: user.id,
        username: `index-creator-${i}`,
        walletAddress: `GINDEXCREATOR${String(i).padStart(43, "0")}`,
        createdAt: new Date(baseTime + i * 60_000),
        updatedAt: new Date(baseTime + i * 60_000),
      })),
    });
    const firstCreator = await prisma.creator.findFirstOrThrow({
      select: { id: true },
      orderBy: { id: "asc" },
    });

    await prisma.donation.createMany({
      data: Array.from({ length: 200 }, (_, i) => ({
        creatorId: firstCreator.id,
        senderAddress: `GINDEXSENDER${String(i).padStart(44, "0")}`,
        amount: 5,
        currency: "XLM",
        verified: i % 10 !== 0,
        transactionHash: `index-tx-${i}`,
        createdAt: new Date(baseTime + i * 60_000),
      })),
    });

    await prisma.emailEvent.createMany({
      data: [
        {
          recipient: "suppressed@example.com",
          subject: "Receipt",
          type: "BOUNCED" as const,
        },
        ...Array.from({ length: 50 }, (_, i) => ({
          recipient: `user-${i}@example.com`,
          subject: "Receipt",
          type: "SENT" as const,
        })),
      ],
    });

    await prisma.$executeRawUnsafe('ANALYZE "Creator"');
    await prisma.$executeRawUnsafe('ANALYZE "Donation"');
    await prisma.$executeRawUnsafe('ANALYZE "EmailEvent"');
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalApiKey === undefined) {
      delete process.env.RESEND_API_KEY;
    } else {
      process.env.RESEND_API_KEY = originalApiKey;
    }
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("uses Donation_verified_createdAt_id_idx for the global verified donations feed (#671)", async () => {
    const plan = await explainWithIndexScan(
      `SELECT "id", "creatorId", "amount", "createdAt"
       FROM "Donation"
       WHERE "verified" = true
       ORDER BY "createdAt" DESC, "id" DESC
       LIMIT 20 OFFSET 0`
    );

    expect(plan).toMatch(/Index (Only )?Scan using "Donation_verified_createdAt_id_idx"/);
  });

  it("uses Creator_createdAt_id_idx for GET /api/creators?sort=newest (#671)", async () => {
    const plan = await explainWithIndexScan(
      `SELECT "id", "username", "createdAt"
       FROM "Creator"
       WHERE "walletAddress" IS NOT NULL
       ORDER BY "createdAt" DESC, "id" DESC
       LIMIT 20 OFFSET 0`
    );

    expect(plan).toMatch(/Index (Only )?Scan using "Creator_createdAt_id_idx"/);
  });

  it("uses Creator_updatedAt_idx for sitemap creator queries (#671)", async () => {
    const plan = await explainWithIndexScan(
      `SELECT "username", "updatedAt"
       FROM "Creator"
       ORDER BY "updatedAt" DESC
       LIMIT 10000 OFFSET 0`
    );

    expect(plan).toMatch(/Index (Only )?Scan using "Creator_updatedAt_idx"/);
  });

  it("uses EmailEvent_recipient_createdAt_idx for sendEmail suppression lookup (#672)", async () => {
    const plan = await explainWithIndexScan(
      `SELECT "id"
       FROM "EmailEvent"
       WHERE "recipient" = 'suppressed@example.com'
         AND "type" IN ('BOUNCED', 'COMPLAINED')
         AND "createdAt" >= NOW() - INTERVAL '7 days'
       LIMIT 1`
    );

    expect(plan).toMatch(
      /(Index (Only )?Scan using|Bitmap Index Scan on) "EmailEvent_recipient_createdAt_idx"/
    );
  });

  it("suppresses a mixed-case recipient against a normalized bounce row in Postgres (#672)", async () => {
    process.env.RESEND_API_KEY = "test-key";
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    await sendEmail({
      to: "  Suppressed@Example.COM ",
      subject: "Test",
      html: "<p>hello</p>",
      text: "hello",
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
