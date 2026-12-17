/**
 * Specific legacy earnings dates requested by the user to be permanently
 * cleared from pending remuneration (Sep 30 – Oct 14, 2026).
 */
export const CLEARED_LEGACY_EARNINGS_DATES = new Set([
  '2026-09-30',
  '2026-10-03',
  '2026-10-08',
  '2026-10-09',
  '2026-10-10',
  '2026-10-13',
  '2026-10-14',
]);

/**
 * Returns the later YYYY-MM-DD watermark string between two optional dates.
 * @param {string|null|undefined} a
 * @param {string|null|undefined} b
 * @returns {string|null}
 */
export function maxIsoDate(a, b) {
  const validA = typeof a === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(a) ? a : null;
  const validB = typeof b === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b) ? b : null;
  if (validA && validB) return validA >= validB ? validA : validB;
  return validA || validB || null;
}

/**
 * Returns true if a given YYYY-MM-DD date has been permanently cleared via
 * legacy cleanup or a pending balance reset watermark.
 * @param {string} date
 * @param {string|null|undefined} remunerationResetBefore
 * @returns {boolean}
 */
export function isDateClearedByReset(date, remunerationResetBefore = null) {
  if (!date || typeof date !== 'string') return false;
  if (CLEARED_LEGACY_EARNINGS_DATES.has(date)) return true;
  if (
    typeof remunerationResetBefore === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(remunerationResetBefore) &&
    date < remunerationResetBefore
  ) {
    return true;
  }
  return false;
}

/**
 * Computes pending (unclaimed/unsettled) remuneration across all past days.
 * Respects both `claimed === true` and `remunerationResetBefore` / legacy cleared dates
 * so previously reset or settled dues cannot reappear on later recalculations or fetches.
 *
 * @param {Record<string, any>} earnings
 * @param {string} todayDateStr - YYYY-MM-DD
 * @param {string|null|undefined} remunerationResetBefore - YYYY-MM-DD
 * @returns {{ totalPending: number, pendingDays: Array<[string, any]> }}
 */
export function computePendingRemuneration(earnings = {}, todayDateStr, remunerationResetBefore = null) {
  const pendingDays = Object.entries(earnings || {})
    .filter(([date, data]) => {
      if (!data || typeof data !== 'object') return false;
      if (!date || date >= todayDateStr) return false;
      if (data.claimed === true) return false;
      if (isDateClearedByReset(date, remunerationResetBefore)) return false;

      const rCalc = parseFloat(data.R_calc || 0);
      const received = parseFloat(data.amount_received || 0);
      return Math.abs(rCalc - received) > 0.01;
    })
    .sort(([aDate], [bDate]) => (aDate < bDate ? -1 : 1));

  const totalPending = pendingDays.reduce((sum, [, data]) => {
    const rCalc = parseFloat(data.R_calc || 0);
    const received = parseFloat(data.amount_received || 0);
    return sum + (rCalc - received);
  }, 0);

  return { totalPending, pendingDays };
}

/**
 * Normalizes an earnings map in-place/shallow-copy so cleared or claimed dates
 * consistently carry `claimed: true` and `amount_received: R_calc`.
 *
 * @param {Record<string, any>} earnings
 * @param {string|null|undefined} remunerationResetBefore
 * @returns {{ earnings: Record<string, any>, changed: boolean }}
 */
export function normalizeClearedEarningsMap(earnings = {}, remunerationResetBefore = null) {
  let changed = false;
  const next = {};

  for (const [date, data] of Object.entries(earnings || {})) {
    if (!data || typeof data !== 'object') {
      next[date] = data;
      continue;
    }

    const rCalc = Number(data.R_calc || 0);
    const isCleared = Boolean(data.claimed) || isDateClearedByReset(date, remunerationResetBefore);

    if (isCleared && (data.claimed !== true || Math.abs(Number(data.amount_received || 0) - rCalc) > 0.01)) {
      changed = true;
      next[date] = {
        ...data,
        claimed: true,
        amount_received: rCalc,
      };
    } else {
      next[date] = data;
    }
  }

  return { earnings: next, changed };
}
