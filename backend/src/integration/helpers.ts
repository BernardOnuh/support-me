import express, { Router } from "express";
import { Keypair } from "@stellar/stellar-sdk";
import prisma from "../prisma";
import { errorHandler } from "../middleware/errorHandler";
import { clearDeletedAtCache, generateToken } from "../middleware/auth";

// Shared plumbing for the Postgres integration suites. Everything here talks to
// the real database created by `npm run test:integration` (test-integration.mjs);
// nothing mocks Prisma.

process.env.JWT_SECRET ||= "integration-test-secret-integration-test-secret";

/** Throws unless the process is bound to the throwaway schema made by test-integration.mjs. */
export function requireIntegrationSchema(): string {
  const schema = process.env.INTEGRATION_SCHEMA;
  if (!schema || !/^integration_[a-f0-9]{32}$/.test(schema)) {
    throw new Error("Use npm run test:integration to create an isolated schema");
  }
  const configuredSchema = new URL(process.env.DATABASE_URL!).searchParams.get("schema");
  if (configuredSchema !== schema) throw new Error("Refusing to truncate outside the integration schema");
  return schema;
}

/** Empties every application table (all but Prisma's own bookkeeping) and resets sequences. */
export async function resetDatabase(): Promise<void> {
  const schema = requireIntegrationSchema();
  const tables = await prisma.$queryRawUnsafe<{ tablename: string }[]>(
    `SELECT tablename FROM pg_tables WHERE schemaname = '${schema}' AND tablename <> '_prisma_migrations'`
  );
  const list = tables.map((t) => `"${schema}"."${t.tablename}"`).join(", ");
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
  clearDeletedAtCache();
}

/** A syntactically valid, unique Stellar account id. */
export function newWallet(): string {
  return Keypair.random().publicKey();
}

/** Mounts a router the way app.ts does, with the real error handler. */
export function appWith(path: string, router: Router) {
  const app = express();
  app.use(express.json());
  app.use(path, router);
  app.use(errorHandler);
  return app;
}

export interface Fixture {
  userId: number;
  creatorId: number;
  username: string;
  wallet: string;
  token: string;
  auth: { Authorization: string };
}

/** Creates a user with a creator profile and a signed session token. */
export async function createCreator(username: string, wallet: string | null = newWallet()): Promise<Fixture> {
  const creator = await prisma.creator.create({
    data: {
      username,
      walletAddress: wallet,
      user: { create: { walletAddress: wallet, email: `${username}@example.test` } },
    },
  });
  const token = generateToken(creator.userId, wallet);
  return {
    userId: creator.userId,
    creatorId: creator.id,
    username,
    wallet: wallet ?? "",
    token,
    auth: { Authorization: `Bearer ${token}` },
  };
}

/** A plain wallet-holding user (a supporter) without a creator profile. */
export async function createSupporter(wallet: string = newWallet()) {
  const user = await prisma.user.create({ data: { walletAddress: wallet } });
  const token = generateToken(user.id, wallet);
  return { userId: user.id, wallet, token, auth: { Authorization: `Bearer ${token}` } };
}
