const VALID_TASK_TYPES = new Set(['normal', 'power', 'kickass', 'uncritical']);
const VALID_TASK_STATUSES = new Set([
  'finished',
  'partly_done',
  'missed',
  'postponed_tomorrow',
  'postponed_later',
  'cancelled',
]);

const EXTENDED_BASKET_COLS = [
  'is_basket_task',
  'is_day_only',
  'committed_percentage',
  'activity_log',
];

const OPTIONAL_TASK_COLS = [
  'created_at',
  'completed_at',
  'planned_date',
  'deadline',
  'importance',
  'urgency',
  'priority',
  'estimated_duration',
  'notes',
  'postponed_to_date',
  'is_core_discipline',
  'core_discipline_id',
  'calendar_sync',
  'audit_notes',
];

const sanitizeBinaryLevel = (val) => (String(val || '').toLowerCase() === 'high' ? 'High' : 'Low');

const sanitizeDateOnly = (val) => {
  if (!val || val === 'unassigned' || val === 'null' || val === 'undefined') return null;
  const str = String(val).trim();
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
};

const sanitizeTimestamp = (val) => {
  if (!val || val === 'null' || val === 'undefined') return null;
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const sanitizeUuid = (val) => {
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)
    ? trimmed
    : null;
};

const clampFiniteNumber = (val, fallback, min, max) => {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

/**
 * Builds a Postgres-safe payload for `public.tasks` upserts.
 */
export function buildTaskDbPayload(task, userId, fallbackDate) {
  const cleanLogDate = sanitizeDateOnly(task.logDate);
  const cleanOriginalDate = sanitizeDateOnly(task.originalDate) || cleanLogDate || fallbackDate;
  const cleanPlannedDate = sanitizeDateOnly(task.plannedDate) || cleanLogDate;
  const cleanPostponedDate = sanitizeDateOnly(task.postponedToDate);

  const cleanType = VALID_TASK_TYPES.has(task.type) ? task.type : 'normal';
  const cleanStatus = VALID_TASK_STATUSES.has(task.status) ? task.status : 'missed';

  return {
    id: task.id,
    user_id: userId,
    log_date: cleanLogDate,
    name: String(task.name || task.title || 'Untitled Task').slice(0, 255),
    tag: task.tag ? String(task.tag).slice(0, 100) : null,
    type: cleanType,
    weight: clampFiniteNumber(task.weight ?? 1.0, 1.0, 0, 999.99),
    damage: clampFiniteNumber(task.damage ?? 0.0, 0.0, 0, 9999.99),
    recurrence: task.recurrence || 'none',
    status: cleanStatus,
    completion_percentage: clampFiniteNumber(task.completionPercentage ?? 0, 0, 0, 1),
    original_date: cleanOriginalDate,
    delay_count: Math.max(0, Math.round(Number(task.delayCount || 0) || 0)),
    calendar_sync: Boolean(task.calendarSync),
    time_block_enabled: Boolean(task.timeBlockEnabled),
    time_block_start: task.timeBlockStart ? String(task.timeBlockStart) : null,
    time_block_end: task.timeBlockEnd ? String(task.timeBlockEnd) : null,
    has_bonus: Boolean(task.hasBonus),
    is_core_discipline: Boolean(task.isCoreDiscipline),
    core_discipline_id: sanitizeUuid(task.coreDisciplineId),
    audit_notes: task.auditNotes ? String(task.auditNotes) : '',
    postponed_to_date: cleanPostponedDate,
    deadline: sanitizeTimestamp(task.deadline),
    importance: sanitizeBinaryLevel(task.importance),
    urgency: sanitizeBinaryLevel(task.urgency),
    priority: sanitizeBinaryLevel(task.priority),
    estimated_duration: task.estimatedDuration ? String(task.estimatedDuration).slice(0, 50) : null,
    notes: task.notes ? String(task.notes) : null,
    created_at: sanitizeTimestamp(task.createdAt) || new Date().toISOString(),
    completed_at: sanitizeTimestamp(task.completedAt),
    planned_date: cleanPlannedDate,
    committed_percentage: clampFiniteNumber(task.committedPercentage ?? 1.0, 1.0, 0, 1),
    activity_log: Array.isArray(task.activityLog) ? task.activityLog : [],
    is_basket_task: task.isBasketTask ?? true,
    is_day_only: task.isDayOnly ?? false,
  };
}

/**
 * Upserts a task into Supabase with automatic missing-column stripping (up to 25 columns),
 * FK `daily_logs` auto-provisioning if needed, and progressive optional-column fallback.
 */
export async function upsertTaskWithFallback(supabaseClient, task, userId, fallbackDate, knownMissingCols = new Set()) {
  if (!supabaseClient || !task?.id || !userId) {
    return { error: new Error('Missing task or user for Supabase sync') };
  }

  const payload = buildTaskDbPayload(task, userId, fallbackDate);
  knownMissingCols.forEach((col) => {
    delete payload[col];
  });

  let ensuredDailyLog = false;
  let strippedExtended = false;
  let strippedOptional = false;
  let lastError = null;

  for (let attempt = 0; attempt < 25; attempt++) {
    const { error } = await supabaseClient
      .from('tasks')
      .upsert(payload, { onConflict: 'id' });

    if (!error) {
      return { error: null };
    }

    lastError = error;

    // 1. Dynamic PostgREST missing-column detection (PGRST204)
    const match = error.message?.match(/Could not find the '([^']+)' column/i);
    if (match && match[1]) {
      const badCol = match[1];
      knownMissingCols.add(badCol);
      delete payload[badCol];
      continue;
    }

    // 2. Foreign key to core_disciplines or daily_logs (23503)
    const isFkError =
      error.code === '23503' ||
      /foreign key constraint/i.test(error.message || '');
    if (isFkError && /core_discipline/i.test(error.message || '') && payload.core_discipline_id) {
      payload.core_discipline_id = null;
      continue;
    }
    if (isFkError && payload.log_date && !ensuredDailyLog) {
      ensuredDailyLog = true;
      await supabaseClient
        .from('daily_logs')
        .upsert(
          { date: payload.log_date, user_id: userId, approval_state: 'draft' },
          { onConflict: 'date,user_id', ignoreDuplicates: true }
        );
      continue;
    }

    // 3. Progressive fallback stripping extended/optional columns
    if (!strippedExtended) {
      strippedExtended = true;
      EXTENDED_BASKET_COLS.forEach((c) => delete payload[c]);
      continue;
    }
    if (!strippedOptional) {
      strippedOptional = true;
      OPTIONAL_TASK_COLS.forEach((c) => delete payload[c]);
      continue;
    }

    break;
  }

  return { error: lastError };
}

/**
 * Reconciles server tasks with local tasks, keeping any unsynced local additions/edits
 * and returning the list of tasks that need to be retried against Supabase.
 */
export function mergeServerAndLocalTasks(serverTasksByDate = {}, prevTasksByDate = {}) {
  const mergedTasks = {};
  const tasksToSync = [];
  const serverIdsByDate = new Map();

  Object.entries(serverTasksByDate).forEach(([d, list]) => {
    mergedTasks[d] = [...(list || [])];
    serverIdsByDate.set(d, new Set((list || []).map((t) => t.id)));
  });

  // Check if any local task ID is present on the server under any date
  const allServerIds = new Set();
  Object.values(serverTasksByDate).forEach((list) => {
    (list || []).forEach((t) => {
      if (t?.id) allServerIds.add(t.id);
    });
  });

  Object.entries(prevTasksByDate || {}).forEach(([d, dTasks]) => {
    (dTasks || []).forEach((dt) => {
      if (!dt || !dt.id) return;

      const onServerUnderSameDate = serverIdsByDate.get(d)?.has(dt.id);
      const onServerAnywhere = allServerIds.has(dt.id);

      if (!onServerAnywhere) {
        // Task is not on the server: if it wasn't confirmed synced (_needsSync !== false),
        // preserve it locally and retry syncing instead of losing it on refresh.
        if (dt._needsSync !== false && dt.status !== 'cancelled') {
          mergedTasks[d] = [...(mergedTasks[d] ?? []), dt];
          tasksToSync.push(dt);
        }
        return;
      }

      if (dt._needsSync === true) {
        if (onServerUnderSameDate) {
          mergedTasks[d] = (mergedTasks[d] ?? []).map((st) => (st.id === dt.id ? dt : st));
        } else {
          // Local moved task to a new date bucket (e.g. assignTaskToToday) before DB caught up
          Object.keys(mergedTasks).forEach((otherDate) => {
            if (otherDate !== d) {
              mergedTasks[otherDate] = (mergedTasks[otherDate] ?? []).filter((t) => t.id !== dt.id);
            }
          });
          mergedTasks[d] = [...(mergedTasks[d] ?? []).filter((t) => t.id !== dt.id), dt];
        }
        tasksToSync.push(dt);
      }
    });
  });

  return { mergedTasks, tasksToSync };
}
