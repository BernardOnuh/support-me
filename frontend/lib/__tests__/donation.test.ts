import { describe, it, expect } from 'vitest';
import {
  parsePresetAmounts,
  MIN_DONATION_AMOUNT,
  MAX_DONATION_DECIMALS,
  MAX_DONATION_PRESETS,
} from '../donation';

describe('donation constants', () => {
  it('pins the shared limits Settings and the donate page rely on', () => {
    expect(MIN_DONATION_AMOUNT).toBe(0.1);
    expect(MAX_DONATION_DECIMALS).toBe(7);
    expect(MAX_DONATION_PRESETS).toBe(6);
  });
});

describe('parsePresetAmounts', () => {
  it('treats empty and separator-only input as no presets', () => {
    expect(parsePresetAmounts('')).toEqual({ ok: true, amounts: [] });
    expect(parsePresetAmounts('   ')).toEqual({ ok: true, amounts: [] });
    expect(parsePresetAmounts(',')).toEqual({ ok: true, amounts: [] });
    expect(parsePresetAmounts(' , , ')).toEqual({ ok: true, amounts: [] });
  });

  it('parses a single amount', () => {
    expect(parsePresetAmounts('5')).toEqual({ ok: true, amounts: [5] });
    expect(parsePresetAmounts(' 2.5 ')).toEqual({ ok: true, amounts: [2.5] });
    expect(parsePresetAmounts('.5')).toEqual({ ok: true, amounts: [0.5] });
  });

  it('sorts ascending, collapses duplicates and ignores empty parts', () => {
    expect(parsePresetAmounts('10, 1, 5, 1, ,10,')).toEqual({
      ok: true,
      amounts: [1, 5, 10],
    });
  });

  it('accepts exactly the maximum number of presets', () => {
    expect(parsePresetAmounts('1,2,3,4,5,6')).toEqual({
      ok: true,
      amounts: [1, 2, 3, 4, 5, 6],
    });
  });

  it('rejects more than the maximum, counting entries before de-duplication', () => {
    expect(parsePresetAmounts('1,2,3,4,5,6,7')).toEqual({
      ok: false,
      error: `Enter at most ${MAX_DONATION_PRESETS} preset amounts.`,
    });
    // Seven copies of the same value are still seven entries typed in.
    expect(parsePresetAmounts('1,1,1,1,1,1,1')).toEqual({
      ok: false,
      error: `Enter at most ${MAX_DONATION_PRESETS} preset amounts.`,
    });
  });

  it('rejects zero, negative and non-numeric amounts', () => {
    for (const input of ['0', '-1', 'abc', '1, two, 3', 'Infinity', 'NaN', '1 2']) {
      expect(parsePresetAmounts(input), input).toEqual({
        ok: false,
        error: 'Preset amounts must be positive numbers.',
      });
    }
  });

  it('rejects amounts below the minimum donation', () => {
    for (const input of ['0.09', '0.01', '5, 0.05']) {
      expect(parsePresetAmounts(input), input).toEqual({
        ok: false,
        error: `Preset amounts must be at least ${MIN_DONATION_AMOUNT}.`,
      });
    }
  });

  it('accepts the minimum amount itself', () => {
    expect(parsePresetAmounts('0.1')).toEqual({ ok: true, amounts: [0.1] });
  });

  it('rounds to stroop precision instead of rejecting extra decimals', () => {
    expect(parsePresetAmounts('1.12345678')).toEqual({ ok: true, amounts: [1.1234568] });
    expect(parsePresetAmounts('1.12345674')).toEqual({ ok: true, amounts: [1.1234567] });
    // Values that round to the same stroop amount collapse into one preset.
    expect(parsePresetAmounts('1.12345678, 1.12345681')).toEqual({
      ok: true,
      amounts: [1.1234568],
    });
  });

  it('applies the minimum check after rounding', () => {
    // Rounds up to exactly the minimum, so it is accepted.
    expect(parsePresetAmounts('0.09999999')).toEqual({ ok: true, amounts: [0.1] });
    // Rounds to a value still below the minimum, so it is rejected.
    expect(parsePresetAmounts('0.0999999')).toEqual({
      ok: false,
      error: `Preset amounts must be at least ${MIN_DONATION_AMOUNT}.`,
    });
  });

  it('has no upper bound on a single preset amount', () => {
    expect(parsePresetAmounts('1000000')).toEqual({ ok: true, amounts: [1000000] });
  });
});
