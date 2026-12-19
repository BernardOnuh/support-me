import type { BalanceLine } from './assets';
import { formatAmount } from './format';
import { horizonServer } from './stellarNetwork';

/**
 * Wallet balances as Horizon reports them: decimal strings with up to seven
 * fractional digits (e.g. "100.5000000"). They are kept as strings end to end
 * so nothing is rounded before it is displayed or compared; `null` means the
 * account holds no such asset (no trustline).
 */
export type Balances = Record<string, string | null>;

/** Which balance line on the account belongs to an asset code. */
export interface BalanceSpec {
  code: string;
  match: (balance: BalanceLine) => boolean;
}

/**
 * Loads an account once and picks out the balance for every requested asset.
 * Rejects when the account cannot be loaded (callers treat a 404 as
 * "unfunded"); an asset the account does not hold is `null`, not "0".
 */
export async function loadBalances(address: string, specs: readonly BalanceSpec[]): Promise<Balances> {
  const account = await horizonServer.loadAccount(address);
  const balances: Balances = {};
  for (const { code, match } of specs) {
    const line = account.balances.find(match) as { balance?: string } | undefined;
    balances[code] = line ? line.balance || '0' : null;
  }
  return balances;
}

/** True for an `-`-free plain decimal such as "12", "12.5" or ".5". */
const PLAIN_DECIMAL = /^(?:\d+\.?\d*|\.\d+)$/;

/** Splits a plain decimal into its integer and fractional digit strings. */
function parts(value: string): [string, string] | null {
  const trimmed = value.trim();
  if (!PLAIN_DECIMAL.test(trimmed)) return null;
  const [integer = '', fraction = ''] = trimmed.split('.');
  return [integer || '0', fraction];
}

/**
 * Compares two non-negative decimal strings exactly (no floats): -1, 0 or 1,
 * or `null` when either is not a plain decimal. Works for any number of
 * fractional digits, so an over-precise typed amount is never rounded into
 * range.
 */
export function compareDecimals(a: string, b: string): -1 | 0 | 1 | null {
  const left = parts(a);
  const right = parts(b);
  if (!left || !right) return null;
  const width = Math.max(left[1].length, right[1].length);
  const x = BigInt(left[0] + left[1].padEnd(width, '0'));
  const y = BigInt(right[0] + right[1].padEnd(width, '0'));
  return x < y ? -1 : x > y ? 1 : 0;
}

/** True when the decimal string is greater than zero. */
export function isPositiveDecimal(value: string | null): boolean {
  return value != null && compareDecimals(value, '0') === 1;
}

/**
 * Drops insignificant zeros ("100.5000000" -> "100.5", "5.0" -> "5") without
 * changing the value. The result is what "Use max" puts in the amount field,
 * so it is exactly the balance and never rounded up past it.
 */
export function trimDecimal(value: string): string {
  const split = parts(value);
  if (!split) return value;
  const integer = split[0].replace(/^0+(?=\d)/, '');
  const fraction = split[1].replace(/0+$/, '');
  return fraction ? `${integer}.${fraction}` : integer;
}

/** Display form of a balance (up to 4 decimals, grouped); an em dash when absent. */
export function formatBalance(value: string | null | undefined): string {
  return value == null ? '—' : formatAmount(Number(value));
}
