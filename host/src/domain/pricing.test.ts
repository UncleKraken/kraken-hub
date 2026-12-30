import { describe, expect, it } from 'vitest';
import { floorToUnit, roundToUnit, toBase, fromBase } from './money.js';
import { boundariesBetween, effectiveRate, pricePrepaid, priceTime, rateFor, type PricePlanConfig } from './pricing.js';

type Hourly = Extract<PricePlanConfig, { kind: 'hourly' }>;
const MIN = 60_000;
const plan = (over: Partial<Hourly> = {}): Hourly => ({ kind: 'hourly', rates: { '1': 200 }, billingUnitMinutes: 1, minimumMinutes: 0, windows: [], ...over });
const at = (h: number, m = 0, dayOffset = 0) => new Date(2026, 11, 30 + dayOffset, h, m, 0).getTime(); // Wed 2026-12-30, local time

describe('rateFor', () => {
  const console4 = plan({ rates: { '1': 300, '2': 400, '4': 600 } });
  it('uses the exact player rate', () => expect(rateFor(console4, 2)).toBe(400));
  it('falls back to the highest defined count below', () => expect(rateFor(console4, 3)).toBe(400));
  it('caps at the highest defined count', () => expect(rateFor(console4, 8)).toBe(600));
});

describe('priceTime', () => {
  it('bills per minute', () => {
    const r = priceTime(plan(), [{ startedAt: 0, endedAt: 30 * MIN, rateMinorPerHour: 200 }], 0);
    expect(r.amountMinor).toBe(100);
  });

  it('rounds up to the billing unit with a 5 second grace', () => {
    const p = plan({ billingUnitMinutes: 15, rates: { '1': 400 } });
    expect(priceTime(p, [{ startedAt: 0, endedAt: 15 * MIN + 4_000, rateMinorPerHour: 400 }], 0).amountMinor).toBe(100);
    expect(priceTime(p, [{ startedAt: 0, endedAt: 16 * MIN, rateMinorPerHour: 400 }], 0).amountMinor).toBe(200);
  });

  it('applies the minimum', () => {
    const r = priceTime(plan({ minimumMinutes: 15 }), [{ startedAt: 0, endedAt: 3 * MIN, rateMinorPerHour: 200 }], 0);
    expect(r.billedMs).toBe(15 * MIN);
    expect(r.amountMinor).toBe(50);
  });

  it('adds segments at their own rates and skips paused gaps', () => {
    const segs = [
      { startedAt: 0, endedAt: 30 * MIN, rateMinorPerHour: 300 }, // 150
      { startedAt: 40 * MIN, endedAt: 70 * MIN, rateMinorPerHour: 600 }, // 300
    ];
    const r = priceTime(plan(), segs, 0);
    expect(r.usedMs).toBe(60 * MIN);
    expect(r.amountMinor).toBe(450);
  });

  it('prices a running segment up to now', () => {
    expect(priceTime(plan(), [{ startedAt: 0, endedAt: null, rateMinorPerHour: 200 }], 90 * MIN).amountMinor).toBe(300);
  });

  it('prices prepaid blocks', () => {
    expect(pricePrepaid(plan({ rates: { '1': 300, '2': 400 } }), 90, 2, at(9))).toBe(600);
  });
});

describe('happy hours (time-of-day pricing)', () => {
  const wed = new Date(2026, 11, 30).getDay(); // weekday of the test date
  const thu = new Date(2026, 11, 31).getDay();
  // 40% off, that weekday, 10:00–14:00.
  const hh = plan({ rates: { '1': 200 }, windows: [{ label: 'Morning', days: [wed], start: '10:00', end: '14:00', discountPct: 40 }] });

  it('discounts the rate only inside the window', () => {
    expect(effectiveRate(hh, 1, at(9, 59))).toBe(200); // before
    expect(effectiveRate(hh, 1, at(10, 0))).toBe(120); // start is inclusive, 40% off
    expect(effectiveRate(hh, 1, at(13, 0))).toBe(120); // inside
    expect(effectiveRate(hh, 1, at(14, 0))).toBe(200); // end is exclusive
    expect(effectiveRate(hh, 1, at(11, 0, 1))).toBe(200); // next day, not in window
  });

  it('keeps per-player rates, discounted', () => {
    const p = plan({ rates: { '1': 200, '2': 300 }, windows: [{ label: 'm', days: [wed], start: '10:00', end: '14:00', discountPct: 50 }] });
    expect(effectiveRate(p, 2, at(11))).toBe(150); // 50% off the 2-player rate
    expect(effectiveRate(p, 2, at(9))).toBe(300);
  });

  it('lists the rate-change boundaries in a range', () => {
    expect(boundariesBetween(hh, at(9), at(15))).toEqual([at(10), at(14)]);
    expect(boundariesBetween(hh, at(10), at(13))).toEqual([]); // no edge strictly inside
    expect(boundariesBetween(hh, at(11, 0, 1), at(13, 0, 1))).toEqual([]); // next day: no window
  });

  it('prices a prepaid block at the rate when it was bought', () => {
    expect(pricePrepaid(hh, 60, 1, at(11))).toBe(120); // bought in happy hour
    expect(pricePrepaid(hh, 60, 1, at(15))).toBe(200); // bought after
  });

  it('a plan with no windows is always the base rate', () => {
    expect(effectiveRate(plan(), 1, at(11))).toBe(200);
    expect(boundariesBetween(plan(), at(0), at(23, 59))).toEqual([]);
  });
});

describe('money', () => {
  const ALL = { code: 'ALL', decimals: 0, rate: 1 };
  const EUR = { code: 'EUR', decimals: 2, rate: 100 };
  it('converts euro cents to lek', () => expect(toBase(2000, EUR, ALL)).toBe(2000));
  it('converts awkward rates with rounding', () => expect(toBase(1999, { ...EUR, rate: 98.5 }, ALL)).toBe(1969));
  it('converts lek to euro cents for display', () => expect(fromBase(2450, EUR, ALL)).toBe(2450));
  it('rounds totals to the cash unit', () => {
    expect(roundToUnit(1845, 10)).toBe(1850);
    expect(roundToUnit(1844, 10)).toBe(1840);
  });
  it('floors change', () => expect(floorToUnit(155, 10)).toBe(150));
});
