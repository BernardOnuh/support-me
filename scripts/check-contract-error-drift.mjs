#!/usr/bin/env node
/**
 * Contract error-code drift check (#659):
 * Parses every `#[contracterror] pub enum ...` in the Soroban contracts and
 * verifies that the frontend error tables in `frontend/lib/contract.ts` match
 * the contract discriminants 1-to-1 (no missing codes, no stale/shifted codes,
 * and no empty messages).
 *
 * Run directly (`node scripts/check-contract-error-drift.mjs`) or imported by
 * `scripts/check-contract-types.mjs`.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FRONTEND_CONTRACT = 'frontend/lib/contract.ts';

const ERROR_MIRRORS = [
  {
    contractFile: 'contracts/donation/src/lib.rs',
    rustEnum: 'DonationError',
    frontendConst: 'CONTRACT_ERRORS',
  },
  {
    contractFile: 'contracts/donation/src/lib.rs',
    rustEnum: 'ChargeError',
    frontendConst: 'CHARGE_ERRORS',
  },
  {
    contractFile: 'contracts/creator-registry/src/lib.rs',
    rustEnum: 'RegistryError',
    frontendConst: 'REGISTRY_ERRORS',
  },
];

const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

/**
 * Parses `#[contracterror] ... pub enum Name { Variant = N, ... }` from Rust source.
 * Returns a Map<number, string> mapping discriminant -> variant name.
 */
export function parseRustContractErrorEnum(rel, enumName) {
  const src = read(rel);
  const re = new RegExp(
    `#\\[contracterror\\][\\s\\S]*?\\bpub enum ${enumName}\\s*\\{([\\s\\S]*?)\\n\\}`,
  );
  const match = src.match(re);
  if (!match) {
    throw new Error(`${rel}: could not find #[contracterror] pub enum ${enumName}`);
  }

  const variants = new Map();
  for (const raw of match[1].split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!line || line.startsWith('#[')) continue;
    const entry = line.match(/^(\w+)\s*=\s*(\d+)\s*,?$/);
    if (!entry) {
      throw new Error(`${rel}: cannot parse variant "${line}" in ${enumName}`);
    }
    const code = Number(entry[2]);
    if (variants.has(code)) {
      throw new Error(`${rel}: duplicate discriminant ${code} in ${enumName}`);
    }
    variants.set(code, entry[1]);
  }

  if (variants.size === 0) {
    throw new Error(`${rel}: ${enumName} declares no variants`);
  }
  return variants;
}

/**
 * Parses `export const CONST_NAME... = { 3: "message", ... };` from TypeScript source.
 * Returns a Map<number, string> mapping numeric code -> message string.
 */
export function parseFrontendErrorTable(rel, constName) {
  const src = read(rel);
  const re = new RegExp(
    `export const ${constName}(?:\\s*:\\s*[^=]+)?\\s*=\\s*\\{([\\s\\S]*?)\\n\\};`,
  );
  const match = src.match(re);
  if (!match) {
    throw new Error(`${rel}: could not find export const ${constName}`);
  }

  const entries = new Map();
  for (const raw of match[1].split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    const entry = line.match(/^(\d+)\s*:\s*(["'`])([\s\S]*?)\2\s*,?$/);
    if (!entry) {
      throw new Error(`${rel}: cannot parse entry "${line}" in ${constName}`);
    }
    const code = Number(entry[1]);
    if (entries.has(code)) {
      throw new Error(`${rel}: duplicate error code ${code} in ${constName}`);
    }
    entries.set(code, entry[3]);
  }

  if (entries.size === 0) {
    throw new Error(`${rel}: ${constName} declares no entries`);
  }
  return entries;
}

/**
 * Checks all configured `#[contracterror]` enums against their frontend maps.
 * Returns `{ problems: string[], summary: { checkedEnums: number, checkedVariants: number } }`.
 */
export function checkContractErrorDrift() {
  const problems = [];
  let checkedVariants = 0;

  for (const mirror of ERROR_MIRRORS) {
    const rustVariants = parseRustContractErrorEnum(mirror.contractFile, mirror.rustEnum);
    const frontendEntries = parseFrontendErrorTable(FRONTEND_CONTRACT, mirror.frontendConst);
    checkedVariants += rustVariants.size;

    for (const [code, variant] of rustVariants) {
      const msg = frontendEntries.get(code);
      if (msg === undefined) {
        problems.push(
          `${FRONTEND_CONTRACT}: ${mirror.frontendConst} is missing code ${code} ` +
            `(${mirror.rustEnum}::${variant} from ${mirror.contractFile}).`,
        );
      } else if (msg.trim().length === 0) {
        problems.push(
          `${FRONTEND_CONTRACT}: ${mirror.frontendConst}[${code}] ` +
            `(${mirror.rustEnum}::${variant}) has an empty message.`,
        );
      }
    }

    for (const code of frontendEntries.keys()) {
      if (!rustVariants.has(code)) {
        problems.push(
          `${FRONTEND_CONTRACT}: ${mirror.frontendConst} declares code ${code}, ` +
            `which does not exist in ${mirror.rustEnum} (${mirror.contractFile}).`,
        );
      }
    }
  }

  return {
    problems,
    summary: {
      checkedEnums: ERROR_MIRRORS.length,
      checkedVariants,
    },
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const { problems, summary } = checkContractErrorDrift();
  if (problems.length > 0) {
    console.error(`Contract error drift detected (${problems.length} problem(s)):\n`);
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error(
      '\nUpdate frontend/lib/contract.ts error tables to match the #[contracterror] enums.',
    );
    process.exit(1);
  }
  console.log(
    `OK: ${summary.checkedVariants} contract error variant(s) across ${summary.checkedEnums} ` +
      `enum(s) match ${FRONTEND_CONTRACT}.`,
  );
}
