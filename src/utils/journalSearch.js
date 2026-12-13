import { format, parseISO } from 'date-fns';

/**
 * Formats a search result date safely, avoiding RangeError on 'unassigned' or invalid date strings.
 * @param {string|null|undefined} dateStr
 * @returns {string}
 */
export function formatSearchResultDate(dateStr) {
  if (!dateStr || dateStr === 'unassigned') return 'Task Basket';
  try {
    const parsed = parseISO(String(dateStr));
    if (Number.isNaN(parsed.getTime())) return String(dateStr);
    return format(parsed, 'MMM d, yyyy');
  } catch {
    return String(dateStr);
  }
}

/**
 * Checks whether a search result date represents a valid calendar date for Dusk Alignment.
 * @param {string|null|undefined} dateStr
 * @returns {boolean}
 */
export function isNavigableJournalDate(dateStr) {
  if (!dateStr || dateStr === 'unassigned') return false;
  try {
    const parsed = parseISO(String(dateStr));
    return !Number.isNaN(parsed.getTime());
  } catch {
    return false;
  }
}

/**
 * Searches dailyLogs and tasks safely across dated entries and Task Basket ('unassigned') tasks.
 * @param {Record<string, any[]>} tasks
 * @param {Record<string, any>} dailyLogs
 * @param {string} query
 * @returns {Array<{ date: string, type: 'log'|'task', matchText: string, label: string }>}
 */
export function searchJournalEntries(tasks = {}, dailyLogs = {}, query = '') {
  if (typeof query !== 'string' || !query.trim()) return [];
  const q = query.trim().toLowerCase();
  const results = [];

  Object.entries(dailyLogs || {}).forEach(([date, log]) => {
    if (!log || typeof log !== 'object') return;
    const learningTexts = Array.isArray(log.learnings)
      ? log.learnings.map((l) => l?.text).filter((v) => typeof v === 'string')
      : [];
    const candidates = [log.highlight, log.learnedNotes, log.reflection, log.epiphany, ...learningTexts];
    const match = candidates.find((f) => typeof f === 'string' && f.toLowerCase().includes(q));
    if (match) {
      results.push({ date, type: 'log', matchText: String(match), label: 'Journal Entry' });
    }
  });

  Object.entries(tasks || {}).forEach(([date, dayTasks]) => {
    if (!Array.isArray(dayTasks)) return;
    dayTasks.forEach((t) => {
      if (!t || typeof t !== 'object') return;
      const fields = [t.name, t.title, t.tag, t.notes, t.auditNotes];
      const matched = fields.some((f) => typeof f === 'string' && f.toLowerCase().includes(q));
      if (matched) {
        const effectiveDate = (date && date !== 'unassigned') ? date : (t.plannedDate || t.logDate || 'unassigned');
        const isBasket = effectiveDate === 'unassigned';
        results.push({
          date: effectiveDate,
          type: 'task',
          matchText: String(t.name || t.title || 'Untitled Task'),
          label: isBasket ? 'Task Basket' : 'Task',
        });
      }
    });
  });

  return results.sort((a, b) => {
    const aUnassigned = !a.date || a.date === 'unassigned';
    const bUnassigned = !b.date || b.date === 'unassigned';
    if (aUnassigned && bUnassigned) return 0;
    if (aUnassigned) return 1;
    if (bUnassigned) return -1;
    return a.date < b.date ? 1 : -1;
  });
}
