import { spawnSync } from "child_process";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";

const scriptPath = path.resolve(__dirname, "../../../test-integration.mjs");
const scriptUrl = pathToFileURL(scriptPath).href;

function runGuardCheck(expression: string): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { isAllowedIntegrationHost, resolveIntegrationDatabase } from ${JSON.stringify(scriptUrl)}; ${expression}`,
    ],
    { encoding: "utf8" }
  );
}

describe("test-integration.mjs local-host safety guard (#679)", () => {
  it("allows localhost, 127.0.0.1, ::1, and *.test hosts", () => {
    const result = runGuardCheck(`
      const allowed = ["localhost", "127.0.0.1", "::1", "[::1]", "db.test", "postgres.local.test"];
      const blocked = ["db.example.com", "localhost.evil.com", ".test", "", "10.0.0.5"];
      for (const host of allowed) {
        if (!isAllowedIntegrationHost(host)) throw new Error("expected allowed: " + host);
      }
      for (const host of blocked) {
        if (isAllowedIntegrationHost(host)) throw new Error("expected blocked: " + host);
      }
    `);

    expect(result.status).toBe(0);
  });

  it("prefers TEST_DATABASE_URL over DATABASE_URL", () => {
    const result = runGuardCheck(`
      const resolved = resolveIntegrationDatabase({
        NODE_ENV: "development",
        DATABASE_URL: "postgresql://user:pass@remote.example.com:5432/prod",
        TEST_DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/supportme",
      });
      if (resolved.sourceVar !== "TEST_DATABASE_URL") {
        throw new Error("expected TEST_DATABASE_URL, got " + resolved.sourceVar);
      }
      if (resolved.targetHost !== "localhost:5432") {
        throw new Error("unexpected targetHost: " + resolved.targetHost);
      }
    `);

    expect(result.status).toBe(0);
  });

  it("aborts for non-local hosts without INTEGRATION_ALLOW_REMOTE=true", () => {
    const result = spawnSync(process.execPath, [scriptPath], {
      cwd: os.tmpdir(),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "development",
        DATABASE_URL: "postgresql://user:pass@shared-db.example.com:5432/supportme",
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Refusing to run integration tests against non-local database host");
    expect(result.stderr).toContain("shared-db.example.com");
    expect(result.stderr).toContain("INTEGRATION_ALLOW_REMOTE=true");
  });

  it("allows a non-local host when INTEGRATION_ALLOW_REMOTE=true is explicitly set", () => {
    const result = runGuardCheck(`
      const resolved = resolveIntegrationDatabase({
        NODE_ENV: "development",
        TEST_DATABASE_URL: "postgresql://user:pass@shared-db.example.com:5432/supportme",
        INTEGRATION_ALLOW_REMOTE: "true",
      });
      if (resolved.targetHost !== "shared-db.example.com:5432") {
        throw new Error("unexpected targetHost: " + resolved.targetHost);
      }
    `);

    expect(result.status).toBe(0);
  });

  it("still aborts when NODE_ENV=production even with a local host or remote override", () => {
    const result = runGuardCheck(`
      let failed = false;
      try {
        resolveIntegrationDatabase({
          NODE_ENV: "production",
          TEST_DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/supportme",
          INTEGRATION_ALLOW_REMOTE: "true",
        });
      } catch (err) {
        failed = err.message.includes("production");
      }
      if (!failed) throw new Error("expected production guard to throw");
    `);

    expect(result.status).toBe(0);
  });
});
