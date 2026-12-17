import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTaskDbPayload,
  mergeServerAndLocalTasks,
  upsertTaskWithFallback,
} from '../src/utils/taskSync.js';

test('buildTaskDbPayload sanitizes kickass task and invalid optional fields safely', () => {
  const payload = buildTaskDbPayload(
    {
      id: 'task-1',
      name: 'Previous penalty',
      type: 'kickass',
      weight: 1,
      damage: 282,
      status: 'missed',
      logDate: '2026-12-17',
      originalDate: '2026-12-17',
      importance: 'Low',
      urgency: 'Low',
      priority: 'Low',
      timeBlockStart: '',
      timeBlockEnd: '',
      coreDisciplineId: '',
      deadline: 'invalid-date',
    },
    'user-123',
    '2026-12-17'
  );

  assert.equal(payload.name, 'Previous penalty');
  assert.equal(payload.type, 'kickass');
  assert.equal(payload.damage, 282);
  assert.equal(payload.log_date, '2026-12-17');
  assert.equal(payload.time_block_start, null);
  assert.equal(payload.time_block_end, null);
  assert.equal(payload.core_discipline_id, null);
  assert.equal(payload.deadline, null);
  assert.equal(payload.importance, 'Low');
});

test('upsertTaskWithFallback succeeds even when 12 optional columns are missing in Supabase schema', async () => {
  const missingColsOnServer = new Set([
    'is_basket_task',
    'is_day_only',
    'committed_percentage',
    'activity_log',
    'created_at',
    'completed_at',
    'planned_date',
    'deadline',
    'importance',
    'urgency',
    'priority',
    'estimated_duration',
  ]);

  let upsertCalls = 0;
  let savedRow = null;

  const mockSupabase = {
    from: (table) => ({
      upsert: async (row) => {
        if (table !== 'tasks') return { error: null };
        upsertCalls += 1;
        for (const col of Object.keys(row)) {
          if (missingColsOnServer.has(col)) {
            return {
              error: { message: `Could not find the '${col}' column of 'tasks' in the schema cache` },
            };
          }
        }
        savedRow = { ...row };
        return { error: null };
      },
    }),
  };

  const trackedMissingCols = new Set();
  const res = await upsertTaskWithFallback(
    mockSupabase,
    { id: 't-new', name: 'Previous penalty', type: 'kickass', damage: 282, logDate: '2026-12-17' },
    'user-1',
    '2026-12-17',
    trackedMissingCols
  );

  assert.equal(res.error, null);
  assert.ok(savedRow);
  assert.equal(savedRow.name, 'Previous penalty');
  assert.equal(savedRow.damage, 282);
  assert.equal(upsertCalls, 13);
  assert.equal(trackedMissingCols.size, 12);
});

test('upsertTaskWithFallback provisions daily_logs and retries on 23503 FK error', async () => {
  let dailyLogCreated = false;
  const mockSupabase = {
    from: (table) => ({
      upsert: async () => {
        if (table === 'daily_logs') {
          dailyLogCreated = true;
          return { error: null };
        }
        if (!dailyLogCreated) {
          return { error: { code: '23503', message: 'violates foreign key constraint tasks_log_date_user_id_fkey' } };
        }
        return { error: null };
      },
    }),
  };

  const res = await upsertTaskWithFallback(
    mockSupabase,
    { id: 't-fk', name: 'Test task', logDate: '2026-12-17' },
    'user-1',
    '2026-12-17'
  );

  assert.equal(res.error, null);
  assert.equal(dailyLogCreated, true);
});

test('mergeServerAndLocalTasks preserves unsynced local tasks for retry and drops remotely deleted synced tasks', () => {
  const serverTasks = {
    '2026-12-17': [
      { id: 'synced-1', name: 'Workout [placeholder]', _needsSync: false },
    ],
  };

  const prevLocalTasks = {
    '2026-12-17': [
      { id: 'synced-1', name: 'Workout [placeholder]', _needsSync: false },
      { id: 'unsynced-1', name: 'Previous penalty', damage: 282, _needsSync: true },
      { id: 'deleted-elsewhere', name: 'Old synced task', _needsSync: false },
    ],
  };

  const { mergedTasks, tasksToSync } = mergeServerAndLocalTasks(serverTasks, prevLocalTasks);

  assert.deepEqual(
    mergedTasks['2026-12-17'].map((t) => t.id),
    ['synced-1', 'unsynced-1']
  );
  assert.equal(tasksToSync.length, 1);
  assert.equal(tasksToSync[0].id, 'unsynced-1');
});
