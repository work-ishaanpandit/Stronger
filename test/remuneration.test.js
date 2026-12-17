import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLEARED_LEGACY_EARNINGS_DATES,
  computePendingRemuneration,
  isDateClearedByReset,
  maxIsoDate,
  normalizeClearedEarningsMap,
} from '../src/utils/remuneration.js';

test('removes the 7 legacy dates from pending remuneration while preserving December balances', () => {
  const earnings = {
    '2026-09-30': { R_calc: -15.00, claimed: false, amount_received: 0 },
    '2026-10-03': { R_calc: -160.00, claimed: false, amount_received: 0 },
    '2026-10-08': { R_calc: -5.00, claimed: false, amount_received: 0 },
    '2026-10-09': { R_calc: -10.00, claimed: false, amount_received: 0 },
    '2026-10-10': { R_calc: 10.00, claimed: false, amount_received: 0 },
    '2026-10-13': { R_calc: -20.00, claimed: false, amount_received: 0 },
    '2026-10-14': { R_calc: -2.33, claimed: false, amount_received: 0 },
    '2026-12-11': { R_calc: -302.59, claimed: false, amount_received: 0 },
    '2026-12-12': { R_calc: -15.00, claimed: false, amount_received: 0 },
    '2026-12-13': { R_calc: 3.57, claimed: false, amount_received: 0 },
    '2026-12-14': { R_calc: 5.86, claimed: false, amount_received: 0 },
    '2026-12-15': { R_calc: 20.00, claimed: false, amount_received: 0 },
    '2026-12-16': { R_calc: 6.00, claimed: false, amount_received: 0 },
    '2026-12-17': { R_calc: 12.00, claimed: false, amount_received: 0 }, // Today, not yet pending
  };

  assert.equal(CLEARED_LEGACY_EARNINGS_DATES.size, 7);

  const { totalPending, pendingDays } = computePendingRemuneration(earnings, '2026-12-17', null);
  assert.equal(pendingDays.length, 6);
  assert.deepEqual(
    pendingDays.map(([d]) => d),
    ['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16']
  );
  assert.ok(Math.abs(totalPending - (-282.16)) < 0.001);
});

test('claimed days and days before remunerationResetBefore never reappear even if R_calc drifts', () => {
  const earnings = {
    // Claimed day whose R_calc later drifted from amount_received
    '2026-12-11': { R_calc: -302.59, claimed: true, amount_received: -15.00 },
    // Unclaimed day before reset watermark (e.g. from stale fetch or recalculation)
    '2026-12-12': { R_calc: -15.00, claimed: false, amount_received: 0 },
    // New day on/after reset watermark (once 2026-12-18 arrives)
    '2026-12-17': { R_calc: 20.00, claimed: false, amount_received: 0 },
    // Partial settlement on/after reset watermark stays pending for remainder
    '2026-12-16': { R_calc: 20.00, claimed: false, amount_received: 5.00 },
  };

  // Before reset watermark, Dec 16 is still before 2026-12-17 if watermark is 2026-12-17
  const afterReset = computePendingRemuneration(earnings, '2026-12-18', '2026-12-17');
  assert.equal(afterReset.pendingDays.length, 1);
  assert.equal(afterReset.pendingDays[0][0], '2026-12-17');
  assert.equal(afterReset.totalPending, 20.00);

  // Without reset watermark on 2026-12-17, claimed Dec 11 stays excluded, partial Dec 16 remains (Due 15.00)
  const partialOnly = computePendingRemuneration(
    {
      '2026-12-11': earnings['2026-12-11'],
      '2026-12-16': earnings['2026-12-16'],
    },
    '2026-12-17',
    null
  );
  assert.equal(partialOnly.pendingDays.length, 1);
  assert.equal(partialOnly.pendingDays[0][0], '2026-12-16');
  assert.equal(partialOnly.totalPending, 15.00);
});

test('normalizeClearedEarningsMap heals cleared rows and maxIsoDate picks latest watermark', () => {
  assert.equal(maxIsoDate('2026-10-15', '2026-12-17'), '2026-12-17');
  assert.equal(maxIsoDate('2026-12-17', null), '2026-12-17');
  assert.equal(isDateClearedByReset('2026-10-03', null), true);
  assert.equal(isDateClearedByReset('2026-12-11', '2026-12-17'), true);
  assert.equal(isDateClearedByReset('2026-12-17', '2026-12-17'), false);

  const raw = {
    '2026-10-03': { R_calc: -160, claimed: false, amount_received: 0 },
    '2026-12-15': { R_calc: 20, claimed: false, amount_received: 5 },
  };
  const { earnings, changed } = normalizeClearedEarningsMap(raw, null);
  assert.equal(changed, true);
  assert.equal(earnings['2026-10-03'].claimed, true);
  assert.equal(earnings['2026-10-03'].amount_received, -160);
  assert.equal(earnings['2026-12-15'].claimed, false);
  assert.equal(earnings['2026-12-15'].amount_received, 5);
});
