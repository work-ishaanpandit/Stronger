import test from 'node:test';
import assert from 'node:assert/strict';
import { searchJournalEntries, formatSearchResultDate, isNavigableJournalDate } from '../src/utils/journalSearch.js';

test('journalSearch handles unassigned Task Basket tasks without invalid date crashes', () => {
  const tasks = {
    unassigned: [
      { id: '1', name: 'Prepare quarterly review', tag: 'Work', notes: 'Include Q4 metrics' },
      null,
    ],
    '2026-12-10': [
      { id: '2', name: 'Review algorithms', tag: 'Study' },
    ],
  };

  const dailyLogs = {
    '2026-12-11': {
      highlight: 'Deep focus day',
      learnings: [{ text: 'Learned about quarterly planning', url: '' }],
    },
    '2026-12-12': null,
  };

  const results = searchJournalEntries(tasks, dailyLogs, 'quarterly');
  assert.equal(results.length, 2);

  const formattedDates = results.map((r) => formatSearchResultDate(r.date));
  assert.deepEqual(formattedDates, ['Dec 11, 2026', 'Task Basket']);

  assert.equal(isNavigableJournalDate(results[0].date), true);
  assert.equal(isNavigableJournalDate(results[1].date), false);
});

test('journalSearch safely handles invalid dates and malformed records', () => {
  assert.equal(formatSearchResultDate('unassigned'), 'Task Basket');
  assert.equal(formatSearchResultDate(null), 'Task Basket');
  assert.equal(formatSearchResultDate('not-a-date'), 'not-a-date');
  assert.equal(isNavigableJournalDate('not-a-date'), false);

  const malformedTasks = {
    badkey: null,
    '2026-12-01': [{ id: '3', name: 12345, notes: 'Searchable note' }],
  };
  const results = searchJournalEntries(malformedTasks, {}, 'searchable');
  assert.equal(results.length, 1);
  assert.equal(results[0].matchText, '12345');
});
