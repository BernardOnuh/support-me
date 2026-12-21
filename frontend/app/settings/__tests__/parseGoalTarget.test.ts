import { describe, it, expect } from 'vitest';
import { parseGoalTarget } from '@/app/settings/page';

describe('parseGoalTarget (#710)', () => {
  it('accepts a plain positive integer', () => {
    expect(parseGoalTarget('100')).toBe(100);
  });

  it('accepts up to 7 decimal places (stroop precision)', () => {
    expect(parseGoalTarget('1.1234567')).toBe(1.1234567);
  });

  it('rejects more than 7 decimal places', () => {
    expect(parseGoalTarget('0.123456789')).toBeNull();
  });

  it('rejects hex notation', () => {
    expect(parseGoalTarget('0x10')).toBeNull();
  });

  it('rejects exponent notation', () => {
    expect(parseGoalTarget('1e3')).toBeNull();
  });

  it('rejects a negative number', () => {
    expect(parseGoalTarget('-5')).toBeNull();
  });

  it('rejects zero', () => {
    expect(parseGoalTarget('0')).toBeNull();
  });

  it('rejects empty or whitespace-only input', () => {
    expect(parseGoalTarget('')).toBeNull();
    expect(parseGoalTarget('   ')).toBeNull();
  });

  it('rejects non-numeric input', () => {
    expect(parseGoalTarget('abc')).toBeNull();
  });

  it('trims surrounding whitespace before validating', () => {
    expect(parseGoalTarget('  50.5  ')).toBe(50.5);
  });

  it('rejects a trailing decimal point with no digits', () => {
    expect(parseGoalTarget('10.')).toBeNull();
  });

  it('rejects a leading decimal point with no leading digit', () => {
    expect(parseGoalTarget('.5')).toBeNull();
  });
});
