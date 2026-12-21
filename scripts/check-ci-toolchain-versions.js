#!/usr/bin/env node
/**
 * Fails CI when a workflow copy of a pinned tool version drifts from the
 * file that is supposed to own it (#802).
 *
 * Two copies are checked, in every workflow under .github/workflows/:
 *
 * 1. Rust: dtolnay/rust-toolchain@master requires an explicit `toolchain:`
 *    input and never reads rust-toolchain.toml, so the version has to be
 *    written in the workflow as well as in rust-toolchain.toml. The toml
 *    file stays the source of truth: every `toolchain:` input must equal
 *    its `channel`, so bumping the channel alone fails here with both
 *    values named instead of CI silently building with the old compiler.
 *
 * 2. stellar-cli: the action is pinned by commit SHA with a trailing
 *    `# vX.Y.Z` comment, and the CLI version is repeated in the `version:`
 *    input. Dependabot's github-actions ecosystem bumps the SHA and the
 *    comment, but the `version:` input is a plain string it cannot see.
 *    Every `version:` input must equal the tag in its trailing comment,
 *    and all workflows must agree on one stellar-cli version.
 *
 * Run directly (`node scripts/check-ci-toolchain-versions.js`). An optional
 * first argument points at another repo root, which the tests use to run
 * the check against fixture workflows. Exits non-zero and prints a
 * diagnostic on drift, so it is safe to wire into CI as its own step.
 */

const fs = require("fs");
const path = require("path");

const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

function readToolchainChannel(repoRoot, failures) {
  const relativeFile = "rust-toolchain.toml";
  let contents;
  try {
    contents = fs.readFileSync(path.join(repoRoot, relativeFile), "utf8");
  } catch {
    failures.push(`${relativeFile}: file is missing, so there is no channel to compare against.`);
    return undefined;
  }

  const match = contents.match(/^\s*channel\s*=\s*"([^"]+)"/m);
  if (!match) {
    failures.push(`${relativeFile}: no channel = "..." line found.`);
    return undefined;
  }
  return match[1].trim();
}

function listWorkflowFiles(repoRoot, failures) {
  const workflowsDir = path.join(repoRoot, ".github", "workflows");
  let entries;
  try {
    entries = fs.readdirSync(workflowsDir);
  } catch {
    failures.push(".github/workflows/: directory is missing, so there is nothing to check.");
    return [];
  }
  return entries
    .filter((entry) => entry.endsWith(".yml") || entry.endsWith(".yaml"))
    .sort()
    .map((entry) => path.join(".github", "workflows", entry));
}

/**
 * Finds `key: value` in the `with:` block of the step whose `uses:` line is
 * at `usesIndex`. Scans forward until the next step or a dedent out of the
 * step, so a same-named input on a later step is never picked up.
 */
function readStepInput(lines, usesIndex, key) {
  const usesIndent = lines[usesIndex].match(/^\s*/)[0].length;
  for (let index = usesIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent < usesIndent) break;
    if (/^\s*-\s+(name|uses|run):/.test(line)) break;

    const match = line.match(new RegExp(`^\\s*${key}:\\s*(\\S.*)$`));
    if (match) {
      // Drop a trailing comment and any surrounding quotes.
      return match[1].split("#")[0].trim().replace(/^["']|["']$/g, "");
    }
  }
  return undefined;
}

function checkWorkflow(repoRoot, relativeFile, channel, failures, counts, stellarVersions) {
  const lines = fs.readFileSync(path.join(repoRoot, relativeFile), "utf8").split("\n");

  lines.forEach((line, index) => {
    const lineNumber = index + 1;

    const rustMatch = line.match(/uses:\s*dtolnay\/rust-toolchain@(\S+)/);
    if (rustMatch) {
      counts.rust += 1;
      const ref = rustMatch[1].split("#")[0];
      const toolchain = readStepInput(lines, index, "toolchain");

      if (/^\d+\.\d+\.\d+$/.test(ref) && channel && ref !== channel) {
        failures.push(
          `${relativeFile}:${lineNumber}: dtolnay/rust-toolchain@${ref} does not match ` +
            `rust-toolchain.toml channel ${channel}. Update whichever one is stale.`
        );
      }
      if (!toolchain) {
        failures.push(
          `${relativeFile}:${lineNumber}: dtolnay/rust-toolchain step has no toolchain: input. ` +
            `The action does not read rust-toolchain.toml, so add toolchain: ${channel || "<channel>"} ` +
            `to match rust-toolchain.toml.`
        );
      } else if (channel && toolchain !== channel) {
        failures.push(
          `${relativeFile}:${lineNumber}: toolchain: ${toolchain} does not match ` +
            `rust-toolchain.toml channel ${channel}. Update whichever one is stale so local ` +
            `builds and CI use the same compiler.`
        );
      }
    }

    const stellarMatch = line.match(/uses:\s*stellar\/stellar-cli@(\S+)(?:\s+#\s*v?(\d+\.\d+\.\d+))?/);
    if (stellarMatch) {
      counts.stellar += 1;
      const ref = stellarMatch[1];
      const commentVersion = stellarMatch[2];
      const refVersion = /^v?\d+\.\d+\.\d+$/.test(ref) ? ref.replace(/^v/, "") : undefined;
      const pinnedVersion = commentVersion || refVersion;
      const version = readStepInput(lines, index, "version");

      if (!pinnedVersion) {
        failures.push(
          `${relativeFile}:${lineNumber}: stellar/stellar-cli@${ref} has no # vX.Y.Z comment ` +
            `naming the pinned release, so the version: input cannot be checked against it. ` +
            `Add the comment Dependabot maintains, for example # v25.2.0.`
        );
      }
      if (commentVersion && refVersion && commentVersion !== refVersion) {
        failures.push(
          `${relativeFile}:${lineNumber}: stellar/stellar-cli@${ref} is tagged ${refVersion} ` +
            `but the trailing comment says v${commentVersion}. Make them agree.`
        );
      }
      if (!version) {
        failures.push(
          `${relativeFile}:${lineNumber}: stellar/stellar-cli step has no version: input, ` +
            `so the installed CLI version is not pinned next to the action.`
        );
      } else {
        stellarVersions.push({ relativeFile, lineNumber, version });
        if (pinnedVersion && version !== pinnedVersion) {
          failures.push(
            `${relativeFile}:${lineNumber}: stellar-cli version: ${version} does not match ` +
              `the pinned action tag v${pinnedVersion}. Dependabot bumps the action SHA and ` +
              `its comment but cannot see the version: input, so update version: to ` +
              `${pinnedVersion} in the same change.`
          );
        }
      }
    }
  });
}

function main() {
  const repoRoot = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_REPO_ROOT;
  const failures = [];
  const counts = { rust: 0, stellar: 0 };
  const stellarVersions = [];

  const channel = readToolchainChannel(repoRoot, failures);
  for (const relativeFile of listWorkflowFiles(repoRoot, failures)) {
    checkWorkflow(repoRoot, relativeFile, channel, failures, counts, stellarVersions);
  }

  if (counts.rust === 0) {
    failures.push(
      "No dtolnay/rust-toolchain step found in .github/workflows/, so the Rust pin is " +
        "unchecked. If the action was replaced, update scripts/check-ci-toolchain-versions.js."
    );
  }
  if (counts.stellar === 0) {
    failures.push(
      "No stellar/stellar-cli step found in .github/workflows/, so the stellar-cli pin is " +
        "unchecked. If the action was replaced, update scripts/check-ci-toolchain-versions.js."
    );
  }

  const distinctStellarVersions = [...new Set(stellarVersions.map((entry) => entry.version))];
  if (distinctStellarVersions.length > 1) {
    const places = stellarVersions
      .map((entry) => `${entry.relativeFile}:${entry.lineNumber} version: ${entry.version}`)
      .join(", ");
    failures.push(
      `stellar-cli version: inputs disagree across workflows (${places}). ` +
        `Pick one version and use it everywhere.`
    );
  }

  if (failures.length > 0) {
    console.error("CI toolchain version drift detected:\n");
    for (const failure of failures) console.error(`- ${failure}\n`);
    process.exit(1);
  }

  console.log(
    `OK: ${counts.rust} rust-toolchain step(s) match rust-toolchain.toml channel ${channel}; ` +
      `${counts.stellar} stellar-cli step(s) match their pinned tag ${distinctStellarVersions[0]}.`
  );
}

main();
