import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Actor } from '../auth.js';
import { openDatabase, type DB } from '../db/index.js';
import { adminCommands, runSetup } from './admin.js';
import { CommandBus } from './bus.js';
import { sessionCommands, settleActiveSessions } from './sessions.js';

// Wed 2026-12-30, local time (the pricing functions read local time, so build timestamps locally).
const at = (h: number, m = 0) => new Date(2026, 11, 30, h, m, 0).getTime();
const WED = new Date(2026, 11, 30).getDay();

let db: DB;
let bus: CommandBus;
let manager: Actor;
let now = at(9, 30);

beforeEach(() => {
  now = at(9, 30);
  db = openDatabase(':memory:');
  runSetup(db, { venueName: 'Kraken', language: 'en', baseCurrency: { code: 'ALL', symbol: 'L', decimals: 0 }, manager: { username: 'boss', displayName: 'Boss', password: 'secret1' } }, now);
  bus = new CommandBus(db, () => now).register(...adminCommands, ...sessionCommands);
  manager = db.prepare("SELECT id, username, display_name AS displayName, role FROM users WHERE username = 'boss'").get() as Actor;
  run('admin.quickSetup', { hourlyRateMinor: 200, pcCount: 1 });
  // Add a happy hour: 40% off this weekday, 10:00–14:00.
  const planId = (db.prepare('SELECT id FROM price_plans LIMIT 1').get() as { id: string }).id;
  run('admin.plan.upsert', {
    id: planId,
    name: 'PC',
    config: { kind: 'hourly', rates: { '1': 200 }, billingUnitMinutes: 1, minimumMinutes: 0, windows: [{ label: 'Morning', days: [WED], start: '10:00', end: '14:00', discountPct: 40 }] },
  });
});

const run = (type: string, payload: unknown) => bus.execute(manager, { type, requestId: randomUUID(), payload }) as Record<string, unknown>;
const pc = () => (db.prepare("SELECT id FROM stations WHERE kind = 'pc' LIMIT 1").get() as { id: string }).id;
const tabTotal = (tabId: string) => (db.prepare('SELECT COALESCE(SUM(amount_minor),0) AS s FROM ledger WHERE tab_id = ?').get(tabId) as { s: number }).s;

describe('happy-hour billing', () => {
  it('splits a session that crosses into happy hour and bills each part at its own rate', () => {
    now = at(9, 30);
    const r = run('session.start', { stationId: pc(), mode: 'postpaid' }); // open-time
    now = at(10, 30); // 30 min before the window + 30 min inside it
    const ended = run('session.end', { sessionId: r.sessionId });
    // 30 min @ 200/h = 100, then 30 min @ 120/h (40% off) = 60  ->  160
    expect(ended.chargedMinor).toBe(160);
    expect(tabTotal(r.tabId as string)).toBe(160);
  });

  it('a session wholly inside happy hour is billed entirely at the discounted rate', () => {
    now = at(11, 0);
    const r = run('session.start', { stationId: pc(), mode: 'postpaid' });
    now = at(12, 0); // one hour, all inside the window
    const ended = run('session.end', { sessionId: r.sessionId });
    expect(ended.chargedMinor).toBe(120);
  });

  it('a session wholly outside happy hour is billed at the base rate', () => {
    now = at(14, 30);
    const r = run('session.start', { stationId: pc(), mode: 'postpaid' });
    now = at(15, 30);
    expect(run('session.end', { sessionId: r.sessionId }).chargedMinor).toBe(200);
  });

  it('the ticker splits a live session at the boundary, mid-session', () => {
    now = at(9, 45);
    const r = run('session.start', { stationId: pc(), mode: 'postpaid' });
    const before = db.prepare('SELECT COUNT(*) AS n FROM session_segments WHERE session_id = ?').get(r.sessionId) as { n: number };
    expect(before.n).toBe(1);
    now = at(10, 15); // crossed 10:00
    const changed = settleActiveSessions(db, now);
    expect(changed).toBe(1);
    const after = db.prepare('SELECT COUNT(*) AS n FROM session_segments WHERE session_id = ?').get(r.sessionId) as { n: number };
    expect(after.n).toBe(2); // split at 10:00
    // Running total so far: 15 min @200 (50) + 15 min @120 (30) = 80
    now = at(10, 15);
    expect(run('session.end', { sessionId: r.sessionId }).chargedMinor).toBe(80);
  });

  it('prepaid started in happy hour is cheaper for the whole block', () => {
    now = at(11, 0);
    const r = run('session.start', { stationId: pc(), mode: 'prepaid', prepaidMinutes: 120 });
    // 120 min @ 120/h = 240 (vs 400 at the base rate)
    expect(tabTotal(r.tabId as string)).toBe(240);
  });
});
