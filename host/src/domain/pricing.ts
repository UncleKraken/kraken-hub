import { z } from 'zod';
import { roundHalfAway } from './money.js';

/**
 * A price plan decides what a station costs. Two kinds:
 * - hourly: a rate per hour, optionally different per player count (consoles).
 * - per_session: a fixed price each time a session is started (some table games).
 */
export const PricePlanConfig = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('hourly'),
    /** Minor units per hour, keyed by player count as a string ("1", "2", "4"). Must include "1". */
    rates: z.record(z.string().regex(/^\d+$/), z.number().int().nonnegative()).refine((r) => '1' in r, {
      message: 'rates must include a 1-player rate',
    }),
    /** Bill in blocks of this many minutes, rounding up. 1 = per minute. */
    billingUnitMinutes: z.number().int().min(1).max(120).default(1),
    /** Minimum billed minutes for any session. */
    minimumMinutes: z.number().int().min(0).max(600).default(0),
    /** Time-of-day discounts ("happy hours"). Each window takes a percent off the rate on its days,
     *  in the venue's local time. Windows stay within one day (start < end); split across midnight
     *  with two windows. Empty = always the base rate. */
    windows: z
      .array(
        z
          .object({
            label: z.string().trim().max(40).default(''),
            days: z.array(z.number().int().min(0).max(6)).min(1), // 0=Sun … 6=Sat
            start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), // "HH:MM" local
            end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
            discountPct: z.number().int().min(1).max(90),
          })
          .refine((w) => hhmmToMin(w.start) < hhmmToMin(w.end), { message: 'window start must be before end' }),
      )
      .max(12)
      .default([]),
  }),
  z.object({
    kind: z.literal('per_session'),
    priceMinor: z.number().int().nonnegative(),
  }),
]);
export type PricePlanConfig = z.infer<typeof PricePlanConfig>;

type HourlyPlan = Extract<PricePlanConfig, { kind: 'hourly' }>;

/** Rate for a player count: the exact key if set, else the highest defined count below it. */
export function rateFor(plan: HourlyPlan, players: number): number {
  const counts = Object.keys(plan.rates)
    .map(Number)
    .filter((n) => n <= players)
    .sort((a, b) => b - a);
  const key = String(counts[0] ?? 1);
  return plan.rates[key] ?? plan.rates['1']!;
}

/** "HH:MM" to minutes from midnight. */
function hhmmToMin(s: string): number {
  const [h, m] = s.split(':').map(Number);
  return h! * 60 + m!;
}

/** The happy-hour window active at `at` (venue local time), or null. First match wins. */
function activeWindow(plan: HourlyPlan, at: number): HourlyPlan['windows'][number] | null {
  const windows = plan.windows ?? [];
  if (windows.length === 0) return null;
  const d = new Date(at);
  const dow = d.getDay();
  const min = d.getHours() * 60 + d.getMinutes();
  for (const w of windows) {
    if (w.days.includes(dow) && min >= hhmmToMin(w.start) && min < hhmmToMin(w.end)) return w;
  }
  return null;
}

/** The hourly rate in effect at `at`, i.e. the base player-count rate less any active happy-hour. */
export function effectiveRate(plan: HourlyPlan, players: number, at: number): number {
  const base = rateFor(plan, players);
  const w = activeWindow(plan, at);
  return w ? Math.max(0, roundHalfAway((base * (100 - w.discountPct)) / 100)) : base;
}

/** Every moment in (from, to] where the effective rate changes — the edges of the happy-hour
 *  windows on each local day in range. Used to split a running session so each part bills at its
 *  own rate. Returns sorted, de-duplicated timestamps. */
export function boundariesBetween(plan: HourlyPlan, from: number, to: number): number[] {
  const windows = plan.windows ?? [];
  if (windows.length === 0 || to <= from) return [];
  const out: number[] = [];
  const day = new Date(from);
  day.setHours(0, 0, 0, 0);
  for (let t = day.getTime(); t <= to; t += 86_400_000) {
    const date = new Date(t);
    const dow = date.getDay();
    for (const w of windows) {
      if (!w.days.includes(dow)) continue;
      for (const hhmm of [w.start, w.end]) {
        const edge = new Date(date);
        edge.setHours(Math.floor(hhmmToMin(hhmm) / 60), hhmmToMin(hhmm) % 60, 0, 0);
        const e = edge.getTime();
        if (e > from && e <= to) out.push(e);
      }
    }
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

export interface Segment {
  startedAt: number;
  /** null = still running; pass `now` to price it. */
  endedAt: number | null;
  rateMinorPerHour: number;
}

const MS_PER_MIN = 60_000;
const MS_PER_HOUR = 3_600_000;

/**
 * Prices the time used across segments (pauses are simply gaps between segments).
 * Exact per-millisecond cost per segment, then the total is rounded up to the plan's
 * billing unit and minimum, with the extra time charged at the last segment's rate.
 */
export function priceTime(plan: Extract<PricePlanConfig, { kind: 'hourly' }>, segments: Segment[], now: number): {
  usedMs: number;
  billedMs: number;
  amountMinor: number;
} {
  let usedMs = 0;
  let exact = 0;
  for (const s of segments) {
    const end = s.endedAt ?? now;
    const ms = Math.max(0, end - s.startedAt);
    usedMs += ms;
    exact += (ms / MS_PER_HOUR) * s.rateMinorPerHour;
  }
  if (segments.length === 0) return { usedMs: 0, billedMs: 0, amountMinor: 0 };

  const unitMs = plan.billingUnitMinutes * MS_PER_MIN;
  // Grace of 5 seconds so a session ended at 15:00.4 isn't billed a whole extra block.
  const blocks = Math.ceil(Math.max(0, usedMs - 5_000) / unitMs);
  const billedMs = Math.max(plan.minimumMinutes * MS_PER_MIN, blocks * unitMs);
  const extraMs = Math.max(0, billedMs - usedMs);
  const lastRate = segments[segments.length - 1]!.rateMinorPerHour;
  exact += (extraMs / MS_PER_HOUR) * lastRate;

  return { usedMs, billedMs, amountMinor: Math.max(0, roundHalfAway(exact)) };
}

/** Price of buying `minutes` of prepaid time at the given player count, at the rate in effect at
 *  `at` (so a block bought during happy hour is cheaper for the whole block). */
export function pricePrepaid(plan: HourlyPlan, minutes: number, players: number, at: number): number {
  return roundHalfAway((minutes / 60) * effectiveRate(plan, players, at));
}
