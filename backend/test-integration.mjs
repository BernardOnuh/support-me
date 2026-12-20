import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * Returns true when `hostname` is a local loopback address or a `*.test` host
 * safe for creating and dropping temporary Postgres databases (#679).
 */
export function isAllowedIntegrationHost(hostname) {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    LOCAL_HOSTS.has(normalized) ||
    (normalized.length > ".test".length && normalized.endsWith(".test"))
  );
}

/**
 * Resolves and validates the target Postgres admin URL for integration tests.
 * Prefers a dedicated `TEST_DATABASE_URL` over `DATABASE_URL` and refuses to
 * run in production or against non-local hosts unless
 * `INTEGRATION_ALLOW_REMOTE=true` (#679).
 */
export function resolveIntegrationDatabase(env = process.env) {
  if (env.NODE_ENV === "production") {
    throw new Error("Integration tests cannot run in production");
  }

  const testUrl = env.TEST_DATABASE_URL?.trim();
  const fallbackUrl = env.DATABASE_URL?.trim();
  const sourceVar = testUrl ? "TEST_DATABASE_URL" : "DATABASE_URL";
  const rawUrl = testUrl || fallbackUrl;

  if (!rawUrl) {
    throw new Error("Set TEST_DATABASE_URL (or DATABASE_URL) to a local/test Postgres database");
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`${sourceVar} is not a valid database URL`);
  }

  const allowRemote = env.INTEGRATION_ALLOW_REMOTE === "true";
  if (!isAllowedIntegrationHost(url.hostname) && !allowRemote) {
    throw new Error(
      `Refusing to run integration tests against non-local database host "${url.hostname}" ` +
        `(from ${sourceVar}). Integration tests execute CREATE DATABASE and DROP DATABASE ` +
        `on the target Postgres server. Set TEST_DATABASE_URL to a local/test database ` +
        `(localhost, 127.0.0.1, ::1, or *.test), or set INTEGRATION_ALLOW_REMOTE=true to override.`
    );
  }

  const targetHost = url.port ? `${url.hostname}:${url.port}` : url.hostname;
  return { url, sourceVar, targetHost };
}

function run(module, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [require.resolve(module), ...args], { env, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${module} exited with ${signal ?? code}`));
    });
  });
}

async function main() {
  await import("dotenv/config");

  const { url, sourceVar, targetHost } = resolveIntegrationDatabase(process.env);

  // Never reuse the caller's database. Create a fresh temporary database (and a
  // matching schema inside it) for each run: historical migrations contain
  // database-wide catalog guards, so an existing enum in another schema could
  // otherwise prevent migrations from being applied correctly.
  const dbName = `integration_${randomUUID().replaceAll("-", "")}`;
  console.log(
    `Running Postgres integration tests against ${targetHost} (from ${sourceVar}); ` +
      `creating temporary database "${dbName}"`
  );

  const { PrismaClient } = await import("@prisma/client");
  const admin = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  const testUrl = new URL(url.toString());
  testUrl.pathname = `/${dbName}`;
  testUrl.searchParams.set("schema", dbName);
  const databaseUrl = testUrl.toString();
  const env = { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl, INTEGRATION_SCHEMA: dbName };
  let created = false;

  try {
    await admin.$executeRawUnsafe(`CREATE DATABASE "${dbName}"`);
    created = true;
    // migrate deploy creates the matching schema inside the temporary database.
    await run("prisma/build/index.js", ["migrate", "deploy"], env);
    await run("jest/bin/jest", ["--config", "jest.integration.config.js", ...process.argv.slice(2)], env);
  } finally {
    try {
      if (created) await admin.$executeRawUnsafe(`DROP DATABASE "${dbName}"`);
    } finally {
      await admin.$disconnect();
    }
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  await main();
}
