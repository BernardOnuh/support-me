import prisma from "../prisma";
import { newWallet, requireIntegrationSchema, resetDatabase } from "./helpers";

// Migration 20261018000000_creator_wallet_unique adds a PARTIAL unique index:
//   CREATE UNIQUE INDEX "Creator_walletAddress_key" ON "Creator" ("walletAddress") WHERE "walletAddress" <> '';
// (migration 20261022000000 later also forbids '' with a CHECK, leaving NULL for "no wallet").
// If the index is dropped or made non-unique, the duplicate-wallet tests below fail.

let n = 0;
function creator(walletAddress: string | null) {
  n += 1;
  return prisma.creator.create({
    data: { username: `wallet-index-${n}`, walletAddress, user: { create: {} } },
  });
}

beforeEach(resetDatabase);

afterAll(async () => {
  await prisma.$disconnect();
});

describe("Creator.walletAddress partial unique index", () => {
  it("exists in the catalog as a unique, partial index", async () => {
    const schema = requireIntegrationSchema();
    const rows = await prisma.$queryRawUnsafe<{ indexdef: string }[]>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = '${schema}' AND indexname = 'Creator_walletAddress_key'`
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].indexdef).toMatch(/CREATE UNIQUE INDEX/);
    expect(rows[0].indexdef).toMatch(/WHERE/);
  });

  it("rejects a second profile claiming the same wallet with P2002", async () => {
    const wallet = newWallet();
    await creator(wallet);
    await expect(creator(wallet)).rejects.toMatchObject({ code: "P2002" });
    expect(await prisma.creator.count()).toBe(1);
    // The failed create's nested user insert rolled back with it.
    expect(await prisma.user.count()).toBe(1);
  });

  it("rejects moving an existing profile onto a wallet another profile owns", async () => {
    const wallet = newWallet();
    await creator(wallet);
    const other = await creator(newWallet());
    await expect(
      prisma.creator.update({ where: { id: other.id }, data: { walletAddress: wallet } })
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("lets exactly one of many concurrent claims of one wallet win", async () => {
    const wallet = newWallet();
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => creator(wallet)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) {
      if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "P2002" });
    }
    expect(await prisma.creator.count()).toBe(1);
  });

  it("allows any number of profiles without a wallet (NULL)", async () => {
    await creator(null);
    await creator(null);
    await creator(null);
    expect(await prisma.creator.count()).toBe(3);
  });

  it("rejects the legacy empty-string sentinel via Creator_walletAddress_not_empty (real CHECK violation)", async () => {
    await expect(creator("")).rejects.toThrow(/Creator_walletAddress_not_empty/);
  });

  it("frees a wallet once its owner clears it to NULL", async () => {
    const wallet = newWallet();
    const first = await creator(wallet);
    await prisma.creator.update({ where: { id: first.id }, data: { walletAddress: null } });
    await expect(creator(wallet)).resolves.toMatchObject({ walletAddress: wallet });
  });
});
