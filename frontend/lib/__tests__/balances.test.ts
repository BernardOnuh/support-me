import { describe, it, expect } from 'vitest';
import { compareDecimals, formatBalance, isPositiveDecimal, trimDecimal } from '../balances';

describe('compareDecimals', () => {
  it('compares exactly at stroop precision, where floats cannot', () => {
    expect(compareDecimals('100.6000001', '100.6000000')).toBe(1);
    expect(compareDecimals('100.6', '100.6000000')).toBe(0);
    expect(compareDecimals('100.5999999', '100.6')).toBe(-1);
    // 0.1 + 0.2 style traps: these two differ by one stroop.
    expect(compareDecimals('0.3000001', '0.3000000')).toBe(1);
  });

  it('orders values across different magnitudes and digit counts', () => {
    expect(compareDecimals('9', '10')).toBe(-1);
    expect(compareDecimals('1000000.0000001', '999999.9999999')).toBe(1);
    expect(compareDecimals('0.4', '0')).toBe(1);
    expect(compareDecimals('0', '0.0000000')).toBe(0);
  });

  it('is exact beyond 2^53 and beyond seven decimals', () => {
    expect(compareDecimals('9007199254740993', '9007199254740992')).toBe(1);
    expect(compareDecimals('1.00000000001', '1.0000000')).toBe(1);
  });

  it('accepts a leading or trailing dot and surrounding spaces', () => {
    expect(compareDecimals('.5', '0.5')).toBe(0);
    expect(compareDecimals('5.', '5')).toBe(0);
    expect(compareDecimals(' 5 ', '5')).toBe(0);
  });

  it('returns null for anything that is not a plain non-negative decimal', () => {
    for (const bad of ['', '.', '-1', '1e3', '1,000', 'abc', '1.2.3', '0x10']) {
      expect(compareDecimals(bad, '1')).toBeNull();
      expect(compareDecimals('1', bad)).toBeNull();
    }
  });
});

describe('isPositiveDecimal', () => {
  it('is true only for a balance above zero', () => {
    expect(isPositiveDecimal('0.0000001')).toBe(true);
    expect(isPositiveDecimal('0.0000000')).toBe(false);
    expect(isPositiveDecimal('0')).toBe(false);
    expect(isPositiveDecimal(null)).toBe(false);
  });
});

describe('trimDecimal', () => {
  it('drops insignificant zeros without changing the value', () => {
    expect(trimDecimal('100.5000000')).toBe('100.5');
    expect(trimDecimal('250.0000000')).toBe('250');
    expect(trimDecimal('0.4000000')).toBe('0.4');
    expect(trimDecimal('007.50')).toBe('7.5');
    expect(trimDecimal('0.0000001')).toBe('0.0000001');
  });

  it('never rounds: the result compares equal to the input', () => {
    for (const value of ['100.5999999', '9007199254740993.1234567', '0.0000001']) {
      expect(compareDecimals(trimDecimal(value), value)).toBe(0);
    }
  });
});

describe('formatBalance', () => {
  it('shows fractional balances with up to four decimals', () => {
    expect(formatBalance('0.4000000')).toBe('0.4');
    expect(formatBalance('100.5000000')).toBe('100.5');
    expect(formatBalance('1234.5678900')).toBe('1,234.5679');
  });

  it('shows an em dash when the asset is not held', () => {
    expect(formatBalance(null)).toBe('—');
    expect(formatBalance(undefined)).toBe('—');
  });
});
