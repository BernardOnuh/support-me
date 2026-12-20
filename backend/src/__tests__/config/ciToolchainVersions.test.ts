import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

/**
 * Runs scripts/check-ci-toolchain-versions.js (#802) the way CI does, plus
 * against fixture workflows, so a drift between rust-toolchain.toml, the
 * workflows' toolchain: inputs and the stellar-cli version: inputs fails
 * locally too, not only in CI.
 */
const scriptPath = path.resolve(__dirname, "../../../../scripts/check-ci-toolchain-versions.js");

function runCheck(repoRoot?: string) {
  const args = repoRoot ? [scriptPath, repoRoot] : [scriptPath];
  return spawnSync(process.execPath, args, { encoding: "utf8" });
}

function writeFixture(workflow: string, channel = "1.92.0"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ci-toolchain-versions-"));
  fs.writeFileSync(path.join(root, "rust-toolchain.toml"), `[toolchain]\nchannel = "${channel}"\n`);
  const workflowsDir = path.join(root, ".github", "workflows");
  fs.mkdirSync(workflowsDir, { recursive: true });
  fs.writeFileSync(path.join(workflowsDir, "ci.yml"), workflow);
  return root;
}

const MATCHING_WORKFLOW = [
  "jobs:",
  "  contracts:",
  "    steps:",
  "      - uses: dtolnay/rust-toolchain@master",
  "        with:",
  "          toolchain: 1.92.0",
  "      - name: Install stellar-cli",
  "        uses: stellar/stellar-cli@28484880988199233a7e8e87c97cb12dac323cb3 # v25.2.0",
  "        with:",
  "          version: 25.2.0",
  "",
].join("\n");

describe("CI toolchain version drift (#802)", () => {
  it("passes on this repo's own workflows", () => {
    const result = runCheck();

    if (result.status !== 0) {
      throw new Error(`check-ci-toolchain-versions.js failed:\n${result.stdout}${result.stderr}`);
    }
    expect(result.stdout).toContain("match rust-toolchain.toml channel");
  });

  it("passes when the fixture copies agree", () => {
    const result = runCheck(writeFixture(MATCHING_WORKFLOW));

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("1 rust-toolchain step(s)");
    expect(result.stdout).toContain("1 stellar-cli step(s)");
  });

  it("fails when rust-toolchain.toml moves and the workflow copy does not", () => {
    const result = runCheck(writeFixture(MATCHING_WORKFLOW, "1.93.0"));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("toolchain: 1.92.0");
    expect(result.stderr).toContain("channel 1.93.0");
  });

  it("fails when the stellar-cli action tag moves and version: does not", () => {
    const bumped = MATCHING_WORKFLOW.replace("# v25.2.0", "# v25.3.0");
    const result = runCheck(writeFixture(bumped));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("version: 25.2.0");
    expect(result.stderr).toContain("v25.3.0");
  });

  it("fails when the rust-toolchain step has no toolchain: input", () => {
    const withoutInput = MATCHING_WORKFLOW.replace("          toolchain: 1.92.0\n", "");
    const result = runCheck(writeFixture(withoutInput));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no toolchain: input");
  });

  it("fails when the stellar-cli pin has no version comment to check against", () => {
    const withoutComment = MATCHING_WORKFLOW.replace(" # v25.2.0", "");
    const result = runCheck(writeFixture(withoutComment));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no # vX.Y.Z comment");
  });
});
