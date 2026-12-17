import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { format, addDays } from 'date-fns';
import { calculateDayEarnings } from '../engine/calculator';
import { generateRollovers, injectCoreDisciplines, getDayStatus } from '../engine/rollover';
import { supabase } from '../lib/supabase';
import { createStudySlice } from './studySlice';
import { searchJournalEntries } from '../utils/journalSearch';
import {
  CLEARED_LEGACY_EARNINGS_DATES,
  computePendingRemuneration,
  isDateClearedByReset,
  maxIsoDate,
  normalizeClearedEarningsMap,
} from '../utils/remuneration';

const ICS_SERVER = import.meta.env.VITE_ICS_SERVER_URL || null;

// ── ICS Server helpers (silent-fail) ─────────────────────────────────────────

const syncToICSServer = async (allTasks) => {
  if (!ICS_SERVER) return;
  try {
    // Sync all tasks with calendarSync=true (not just timeBlockEnabled)
    const flat = Object.values(allTasks || {}).flat().filter(t => t && t.calendarSync);
    if (!flat || flat.length === 0) return;
    await fetch(`${ICS_SERVER}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tasks: flat }),
    });
  } catch (_) { /* ICS server offline — silent fail */ }
};

const removeFromICSServer = async (taskId) => {
  if (!ICS_SERVER) return;
  try {
    await fetch(`${ICS_SERVER}/api/sync/${taskId}`, { method: 'DELETE' });
  } catch (_) {}
};

// ── Supabase helpers ──────────────────────────────────────────────────────────

const getUser = async () => {
  const { data: { user } } = await supabase.auth.getUser();
  return user;
};

/**
 * Resiliently upserts one or more earnings rows to Supabase, dynamically stripping
 * missing optional columns if the remote schema lags behind, and falling back to
 * targeted per-row settlement updates if batch upsert fails.
 */
const upsertEarningsRowsWithFallback = async (rows, userId, defaultSettings = {}) => {
  if (!Array.isArray(rows) || rows.length === 0 || !userId) return { error: null };

  const stripCols = new Set(window._knownMissingEarningsCols || []);

  const buildPayload = (row) => {
    const data = row.data || row;
    const payload = {
      date: row.date,
      user_id: userId,
      r_calc: data.R_calc ?? 0,
      e_base: data.E_base ?? 0,
      p_base: data.P_base ?? 0,
      p_potential: data.P_potential ?? 0,
      d_tot: data.D_tot ?? 0,
      m_pow: data.M_pow ?? 1,
      new_debt: data.newDebt ?? 0,
      amount_earned: data.R_calc ?? 0,
      multiplier_applied: data.M_pow ?? 1,
      total_damage: data.D_tot ?? 0,
      negative_carryover: data.newDebt ?? 0,
      claimed: Boolean(data.claimed ?? false),
      amount_received: Number(data.amount_received ?? 0),
      currency: data.currency || defaultSettings?.currency || 'INR',
      max_daily_remuneration: data.maxDailyRemuneration || defaultSettings?.maxDailyRemuneration || 1000,
    };
    stripCols.forEach((col) => delete payload[col]);
    return payload;
  };

  let lastError = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const payloads = rows.map(buildPayload);
    const { error } = await supabase.from('earnings').upsert(payloads, { onConflict: 'date,user_id' });
    if (!error) return { error: null };

    lastError = error;
    const match = error.message?.match(/Could not find the '([^']+)' column/i);
    if (match && match[1]) {
      const badCol = match[1];
      if (!window._knownMissingEarningsCols) window._knownMissingEarningsCols = new Set();
      window._knownMissingEarningsCols.add(badCol);
      stripCols.add(badCol);
      continue;
    }

    if (attempt === 0) {
      stripCols.add('currency');
      stripCols.add('max_daily_remuneration');
    } else if (attempt === 1) {
      ['r_calc', 'e_base', 'p_base', 'p_potential', 'd_tot', 'm_pow', 'new_debt'].forEach((c) => stripCols.add(c));
    } else {
      break;
    }
  }

  // Fallback: update settlement columns per row directly in case an existing row can be updated even when upsert fails
  let anySucceeded = false;
  for (const row of rows) {
    const data = row.data || row;
    const updatePayload = {
      claimed: Boolean(data.claimed ?? false),
      amount_received: Number(data.amount_received ?? 0),
    };
    const { error: updErr } = await supabase
      .from('earnings')
      .update(updatePayload)
      .eq('user_id', userId)
      .eq('date', row.date);
    if (!updErr) anySucceeded = true;
  }

  return anySucceeded ? { error: null } : { error: lastError };
};

// ─────────────────────────────────────────────────────────────────────────────

const todayStr = () => format(new Date(), 'yyyy-MM-dd');
const sanitizeBinaryLevel = (val) => (String(val || '').toLowerCase() === 'high' ? 'High' : 'Low');

const useStore = create(
  persist(
    (set, get) => ({
      // ── Core state ──────────────────────────────────────────────────────────
      dailyLogs: {},
      tasks: {},
      coreDisciplines: [],
      earnings: {},
      remunerationResetBefore: null,
      activeTab: 'dawn',
      duskDate: todayStr(),
      calendarToken: null,
      userProfile: null,
      userRole: 'user',
      accountStatus: 'ACTIVE',
      subscriptionStatus: 'NONE',
      accessType: 'GRANDFATHERED',
      profileState: 'loading', // 'loading' | 'loaded' | 'not_found' | 'error'
      profileError: null,
      settings: {
        currency: 'INR',
        maxDailyRemuneration: 1000,
      },

      // ── Study Mode Slice ────────────────────────────────────────────────────
      ...createStudySlice(set, get),

      // ── Tab navigation & Settings ───────────────────────────────────────────
      setActiveTab: (tab) => set({ activeTab: tab }),
      resetStore: () => set({
        dailyLogs: {},
        tasks: {},
        coreDisciplines: [],
        earnings: {},
        remunerationResetBefore: null,
        studySessions: {},
        studyBlocks: {},
        studyPhases: {},
        studyRevisions: {},
        activeStudySessionId: null,
        activeStudyBlockId: null,
        activeStudyPhaseId: null,
        studyWorkflowStep: 'setup',
        studySyncStatus: 'synced',
        userProfile: null,
        userRole: 'user',
        accountStatus: 'ACTIVE',
        subscriptionStatus: 'NONE',
        accessType: 'GRANDFATHERED',
        profileState: 'loading',
        profileError: null,
      }),
      setDuskDate:  (date) => set({ duskDate: date }),
      updateSettings: async ({ currency, maxDailyRemuneration }) => {
        const numVal = Number(maxDailyRemuneration);
        if (isNaN(numVal) || numVal <= 0) return { error: 'Invalid maximum daily remuneration' };
        const curr = currency || 'INR';

        set((state) => ({
          settings: { currency: curr, maxDailyRemuneration: numVal }
        }));

        const user = await getUser();
        if (user) {
          await supabase.from('profiles').upsert({
            id: user.id,
            currency: curr,
            max_daily_remuneration: numVal,
          }, { onConflict: 'id' });
        }

        const today = todayStr();
        get().recalcEarnings(today);
        return { success: true };
      },

      // ── Supabase: Fetch all data for logged-in user ─────────────────────────
      fetchFromSupabase: async () => {
        const user = await getUser();
        if (!user) {
          get().resetStore();
          return;
        }

        const isSwitchingUser = get().userProfile?.id && get().userProfile.id !== user.id;
        if (isSwitchingUser) {
          // Clear previous user data state before fetching new user data
          set({
            dailyLogs: {},
            tasks: {},
            coreDisciplines: [],
            earnings: {},
            remunerationResetBefore: null,
            profileState: 'loading',
            profileError: null
          });
        } else if (get().profileState !== 'loaded') {
          set({ profileState: 'loading', profileError: null });
        }

        const prevEarnings = isSwitchingUser ? {} : (get().earnings || {});
        const prevResetBefore = isSwitchingUser ? null : get().remunerationResetBefore;

        const [logsRes, tasksRes, cdRes, earnRes, profileRes] = await Promise.all([
          supabase.from('daily_logs').select('*').eq('user_id', user.id),
          supabase.from('tasks').select('*').eq('user_id', user.id),
          supabase.from('core_disciplines').select('*').eq('user_id', user.id),
          supabase.from('earnings').select('*').eq('user_id', user.id),
          supabase.from('profiles').select('*').eq('id', user.id).maybeSingle(),
        ]);

        // Handle profile query error with graceful fallback for schema cache transitions
        if (profileRes.error) {
          console.warn('Database error fetching full profile, trying basic profile fallback:', profileRes.error);
          const { data: basicProf, error: basicErr } = await supabase
            .from('profiles')
            .select('id, calendar_token, currency, max_daily_remuneration')
            .eq('id', user.id)
            .maybeSingle();

          if (!basicErr && basicProf) {
            const isPrimaryAdmin = user.email?.toLowerCase() === 'work.ishaanpandit@gmail.com';
            set({
              userProfile: basicProf,
              userRole: isPrimaryAdmin ? 'admin' : 'user',
              accountStatus: 'ACTIVE',
              subscriptionStatus: 'ACTIVE',
              accessType: isPrimaryAdmin ? 'ADMIN' : 'GRANDFATHERED',
              profileState: 'loaded',
              profileError: null,
              calendarToken: basicProf.calendar_token || null,
              settings: {
                currency: basicProf.currency || 'INR',
                maxDailyRemuneration: basicProf.max_daily_remuneration || 1000,
              }
            });
            return;
          }

          set({
            profileState: 'error',
            profileError: profileRes.error.message || 'Failed to fetch user profile from Supabase'
          });
          return;
        }

        if (logsRes.error || tasksRes.error || cdRes.error || earnRes.error) {
          console.error('Database error fetching user logs/tasks:', logsRes.error || tasksRes.error || cdRes.error || earnRes.error);
        }

        let prof = profileRes.data;

        // Genuine new user creation ONLY when query succeeded with data === null
        if (!prof) {
          const isPrimaryAdmin = user.email?.toLowerCase() === 'work.ishaanpandit@gmail.com';
          const newProf = {
            id: user.id,
            email: user.email,
            full_name: user.user_metadata?.full_name || user.user_metadata?.name || user.email,
            role: isPrimaryAdmin ? 'admin' : 'user',
            account_status: isPrimaryAdmin ? 'ACTIVE' : 'PENDING_APPROVAL',
            subscription_status: isPrimaryAdmin ? 'ACTIVE' : 'NONE',
            access_type: isPrimaryAdmin ? 'ADMIN' : 'SUBSCRIBER',
          };

          const { data: created, error: createErr } = await supabase.from('profiles').insert(newProf).select().single();
          if (createErr) {
            console.error('Error creating profile for new user:', createErr);
            set({ profileState: 'error', profileError: createErr.message });
            return;
          }
          prof = created || newProf;
        }

        set({
          userProfile: prof,
          userRole: prof.role || 'user',
          accountStatus: prof.account_status || 'ACTIVE',
          subscriptionStatus: prof.subscription_status || 'NONE',
          accessType: prof.access_type || 'GRANDFATHERED',
          profileState: 'loaded',
          profileError: null,
          calendarToken: prof.calendar_token || null,
          settings: {
            currency: prof.currency || 'INR',
            maxDailyRemuneration: prof.max_daily_remuneration || 1000,
          }
        });

        const existingDailyLogs = get().dailyLogs || {};
        const dailyLogs = { ...existingDailyLogs };
        (logsRes.data || []).forEach(log => {
          const localLog = existingDailyLogs[log.date];
          const serverTime = new Date(log.created_at || 0).getTime();
          const localTime = new Date(localLog?.updatedAt || localLog?.createdAt || 0).getTime();

          // If local log was updated recently and has non-empty fields, don't overwrite with older server fields
          if (localLog && localTime > serverTime) {
            dailyLogs[log.date] = {
              ...localLog,
              approvalState: log.approval_state || localLog.approvalState,
              isLocked: log.is_locked ?? localLog.isLocked,
            };
            return;
          }

          // Parse learnings from server learned_notes if local doesn't have learnings
          let learnings = localLog?.learnings;
          if (!learnings || learnings.length === 0) {
            if (log.learned_notes) {
              learnings = log.learned_notes.split('\n---\n').map(t => ({ text: t, url: log.learned_source_url || '' }));
            } else {
              learnings = [{ text: '', url: '' }];
            }
          }

          dailyLogs[log.date] = {
            highlight: (localLog?.highlight && !log.highlight) ? localLog.highlight : (log.highlight ?? ''),
            learnedNotes: (localLog?.learnedNotes && !log.learned_notes) ? localLog.learnedNotes : (log.learned_notes ?? ''),
            learnedSourceUrl: (localLog?.learnedSourceUrl && !log.learned_source_url) ? localLog.learnedSourceUrl : (log.learned_source_url ?? ''),
            reflection: (localLog?.reflection && !log.reflection) ? localLog.reflection : (log.reflection ?? ''),
            epiphany: (localLog?.epiphany && !log.epiphany) ? localLog.epiphany : (log.epiphany ?? ''),
            isEpiphanyVisible: log.is_epiphany_visible ?? localLog?.isEpiphanyVisible ?? false,
            isLocked: log.is_locked ?? localLog?.isLocked ?? false,
            approvalState: log.approval_state || localLog?.approvalState || 'draft',
            createdAt: log.created_at || localLog?.createdAt || new Date().toISOString(),
            updatedAt: log.created_at,
            learnings,
          };
        });

        const tasks = {};
        (tasksRes.data || []).forEach(t => {
          const dKey = t.log_date || 'unassigned';
          if (!tasks[dKey]) tasks[dKey] = [];

          // Match local task to preserve client-side fields if remote DB columns have not been migrated yet
          const localMatch = (get().tasks[dKey] ?? []).find(lt => lt && lt.id === t.id)
            || Object.values(get().tasks).flat().find(lt => lt && lt.id === t.id);

          const localTime = new Date(localMatch?.updatedAt || 0).getTime();
          const serverTime = new Date(t.updated_at || t.created_at || 0).getTime();
          const localIsNewer = localMatch && localTime > serverTime;

          tasks[dKey].push({
            id: t.id,
            name: localIsNewer && localMatch.name ? localMatch.name : (t.name || localMatch?.name || 'Untitled Task'),
            tag: localIsNewer ? (localMatch.tag ?? t.tag) : (t.tag ?? localMatch?.tag ?? null),
            type: localIsNewer && localMatch.type ? localMatch.type : (t.type || localMatch?.type || 'normal'),
            weight: localIsNewer && localMatch.weight != null ? localMatch.weight : t.weight,
            damage: localIsNewer && localMatch.damage != null ? localMatch.damage : t.damage,
            recurrence: localIsNewer && localMatch.recurrence ? localMatch.recurrence : t.recurrence,
            status: localIsNewer && localMatch.status ? localMatch.status : t.status,
            completionPercentage: localIsNewer && localMatch.completionPercentage != null ? localMatch.completionPercentage : t.completion_percentage,
            logDate: t.log_date || null,
            originalDate: t.original_date || t.log_date || null,
            calendarSync: t.calendar_sync,
            timeBlockEnabled: t.time_block_enabled,
            timeBlockStart: t.time_block_start,
            timeBlockEnd: t.time_block_end,
            hasBonus: t.has_bonus,
            delayCount: t.delay_count,
            isCoreDiscipline: t.is_core_discipline,
            coreDisciplineId: t.core_discipline_id,
            auditNotes: localIsNewer && localMatch.auditNotes ? localMatch.auditNotes : (t.audit_notes ?? localMatch?.auditNotes ?? ''),
            postponedToDate: t.postponed_to_date || null,

            // Eisenhower & Basket fields: use DB if present, fallback to local match state
            deadline: localIsNewer && localMatch.deadline !== undefined ? localMatch.deadline : (t.deadline !== undefined && t.deadline !== null ? t.deadline : (localMatch?.deadline || null)),
            importance: sanitizeBinaryLevel(localIsNewer ? (localMatch.importance || t.importance) : (t.importance || localMatch?.importance)),
            urgency: sanitizeBinaryLevel(localIsNewer ? (localMatch.urgency || t.urgency) : (t.urgency || localMatch?.urgency)),
            priority: sanitizeBinaryLevel(localIsNewer ? (localMatch.priority || t.priority) : (t.priority || localMatch?.priority)),
            estimatedDuration: localIsNewer && localMatch.estimatedDuration !== undefined ? localMatch.estimatedDuration : (t.estimated_duration !== undefined && t.estimated_duration !== null ? t.estimated_duration : (localMatch?.estimatedDuration || null)),
            notes: localIsNewer && localMatch.notes !== undefined ? localMatch.notes : (t.notes !== undefined && t.notes !== null ? t.notes : (localMatch?.notes || null)),
            createdAt: t.created_at !== undefined && t.created_at !== null ? t.created_at : (localMatch?.createdAt || null),
            completedAt: localIsNewer ? (localMatch.completedAt ?? t.completed_at) : (t.completed_at || localMatch?.completedAt || null),
            plannedDate: t.planned_date !== undefined && t.planned_date !== null ? t.planned_date : (localMatch?.plannedDate || t.log_date || null),
            committedPercentage: t.committed_percentage != null ? Number(t.committed_percentage) : (localMatch?.committedPercentage ?? 1.0),
            activityLog: Array.isArray(t.activity_log) ? t.activity_log : (localMatch?.activityLog ?? []),
            isBasketTask: t.is_basket_task ?? (localMatch?.isBasketTask ?? true),
            isDayOnly: t.is_day_only ?? (localMatch?.isDayOnly ?? false),
            updatedAt: localIsNewer ? localMatch.updatedAt : (t.updated_at || t.created_at || null),
          });
        });

        const serverResetBefore = user.user_metadata?.remuneration_reset_before || null;
        const effectiveResetBefore = maxIsoDate(prevResetBefore, serverResetBefore);
        if (effectiveResetBefore && effectiveResetBefore !== serverResetBefore) {
          supabase.auth.updateUser({ data: { remuneration_reset_before: effectiveResetBefore } }).catch(() => {});
        }

        const rowsToRepairInDb = [];
        let earnings = {};
        if (earnRes.error) {
          earnings = normalizeClearedEarningsMap(prevEarnings, effectiveResetBefore).earnings;
        } else {
          (earnRes.data || []).forEach(e => {
            const localE = prevEarnings[e.date];
            const rCalc = Number(e.r_calc ?? e.amount_earned ?? 0);
            const serverReceived = Number(e.amount_received || 0);
            const isCleared = Boolean(e.claimed) || Boolean(localE?.claimed) || isDateClearedByReset(e.date, effectiveResetBefore);

            let amountReceived;
            if (isCleared) {
              amountReceived = rCalc;
            } else if (localE?.settledAt) {
              amountReceived = Number(localE.amount_received || 0);
            } else {
              amountReceived = serverReceived;
            }

            earnings[e.date] = {
              R_calc: rCalc,
              E_base: e.e_base ?? 0,
              P_base: e.p_base ?? 0,
              P_potential: e.p_potential ?? 0,
              D_tot: e.d_tot ?? e.total_damage ?? 0,
              M_pow: e.m_pow ?? e.multiplier_applied ?? 1,
              newDebt: e.new_debt ?? e.negative_carryover ?? 0,
              claimed: isCleared,
              amount_received: amountReceived,
              currency: e.currency || 'INR',
              maxDailyRemuneration: e.max_daily_remuneration != null ? Number(e.max_daily_remuneration) : 1000,
              ...(localE?.settledAt ? { settledAt: localE.settledAt } : {}),
            };

            if (isCleared && (e.claimed !== true || Math.abs(serverReceived - rCalc) > 0.01)) {
              rowsToRepairInDb.push({ date: e.date, data: earnings[e.date] });
            }
          });
        }

        if (rowsToRepairInDb.length > 0) {
          const settingsSnapshot = {
            currency: profileRes.data?.currency || get().settings?.currency || 'INR',
            maxDailyRemuneration: profileRes.data?.max_daily_remuneration != null
              ? Number(profileRes.data.max_daily_remuneration)
              : (get().settings?.maxDailyRemuneration || 1000),
          };
          upsertEarningsRowsWithFallback(rowsToRepairInDb, user.id, settingsSnapshot).catch(() => {});
        }

        // Merge locally injected tasks that might not have reached Supabase yet
        const existingTasks = get().tasks;
        const mergedTasks = { ...tasks };
        Object.entries(existingTasks).forEach(([d, dTasks]) => {
          const newlyAdded = (dTasks ?? []).filter(dt => !(tasks[d] ?? []).some(st => st.id === dt.id));
          if (newlyAdded.length > 0) {
            mergedTasks[d] = [...(mergedTasks[d] ?? []), ...newlyAdded];
          }
        });

        // Ensure all tasks have binary High/Low importance, urgency, and priority
        Object.keys(mergedTasks).forEach((d) => {
          mergedTasks[d] = (mergedTasks[d] || []).map((task) => ({
            ...task,
            importance: sanitizeBinaryLevel(task.importance),
            urgency: sanitizeBinaryLevel(task.urgency),
            priority: sanitizeBinaryLevel(task.priority),
          }));
        });

        // Background migration: convert any lingering 'Medium' records in Supabase to 'Low'
        (async () => {
          try {
            await supabase.from('tasks').update({ importance: 'Low' }).eq('user_id', user.id).ilike('importance', 'medium');
            await supabase.from('tasks').update({ urgency: 'Low' }).eq('user_id', user.id).ilike('urgency', 'medium');
            await supabase.from('tasks').update({ priority: 'Low' }).eq('user_id', user.id).ilike('priority', 'medium');
          } catch (e) {
            // Ignored if columns not yet present in remote DB
          }
        })();

        const coreDiscList = cdRes.data || [];
        const calendarToken = profileRes.data?.calendar_token ?? null;
        const userCurrency = profileRes.data?.currency || get().settings?.currency || 'INR';
        const userMaxDaily = profileRes.data?.max_daily_remuneration != null
          ? Number(profileRes.data.max_daily_remuneration)
          : (get().settings?.maxDailyRemuneration || 1000);

        set({
          dailyLogs,
          tasks: mergedTasks,
          coreDisciplines: coreDiscList,
          earnings,
          remunerationResetBefore: effectiveResetBefore,
          calendarToken,
          settings: { currency: userCurrency, maxDailyRemuneration: userMaxDaily }
        });

        // ── Fetch Study Mode Records & Hydrate ─────────────────────────────────
        try {
          const [sessRes, blocksRes, phasesRes, revRes] = await Promise.all([
            supabase.from('study_sessions').select('*').eq('user_id', user.id),
            supabase.from('study_blocks').select('*').eq('user_id', user.id),
            supabase.from('study_phases').select('*').eq('user_id', user.id),
            supabase.from('study_revisions').select('*').eq('user_id', user.id),
          ]);

          const hasMissingTable = [sessRes, blocksRes, phasesRes, revRes].some(
            (r) => r.error && (r.error.code === 'PGRST204' || r.error.message?.includes('schema cache'))
          );

          if (hasMissingTable) {
            console.warn('Study Mode tables have not been created yet in Supabase.');
            set({ studySyncStatus: 'tables_missing' });
            get().initOrResumeStudyState();
          } else {
            const studySessions = { ...get().studySessions };
            if (sessRes?.data) {
              sessRes.data.forEach((s) => {
                const localS = studySessions[s.id];
                const localTime = new Date(localS?.updatedAt || localS?.createdAt || 0).getTime();
                const serverTime = new Date(s.updated_at || s.created_at || 0).getTime();
                if (localS && localTime > serverTime) {
                  return; // Local is newer! Preserve local state
                }
                studySessions[s.id] = {
                  id: s.id,
                  userId: s.user_id,
                  date: s.date,
                  startedAt: s.started_at,
                  endedAt: s.ended_at,
                  brainDump: s.brain_dump,
                  status: s.status,
                  createdAt: s.created_at,
                  updatedAt: s.updated_at,
                };
              });
            }

            const studyBlocks = { ...get().studyBlocks };
            if (blocksRes?.data) {
              blocksRes.data.forEach((b) => {
                const localB = studyBlocks[b.id];
                const localTime = new Date(localB?.updatedAt || localB?.createdAt || 0).getTime();
                const serverTime = new Date(b.updated_at || b.created_at || 0).getTime();
                if (localB && localTime > serverTime) {
                  return; // Local is newer! Preserve actualOutcome, nextAction, focusRating, status!
                }
                studyBlocks[b.id] = {
                  id: b.id,
                  sessionId: b.session_id,
                  userId: b.user_id,
                  sequenceNumber: b.sequence_number,
                  course: b.course,
                  topic: b.topic,
                  plannedOutcome: b.planned_outcome,
                  actualOutcome: b.actual_outcome,
                  nextAction: b.next_action,
                  focusRating: b.focus_rating,
                  status: b.status,
                  recallCompleteness: b.recall_completeness,
                  createdAt: b.created_at,
                  updatedAt: b.updated_at,
                };
              });
            }

            const studyPhases = { ...get().studyPhases };
            if (phasesRes?.data) {
              phasesRes.data.forEach((p) => {
                const localP = studyPhases[p.id];
                const localTime = new Date(localP?.updatedAt || localP?.createdAt || 0).getTime();
                const serverTime = new Date(p.updated_at || p.created_at || 0).getTime();
                if (localP && localTime > serverTime) {
                  return; // Local is newer! Preserve completed status, break status, pauses, endedAt!
                }
                studyPhases[p.id] = {
                  id: p.id,
                  blockId: p.block_id,
                  userId: p.user_id,
                  phaseType: p.phase_type,
                  targetDuration: p.target_duration,
                  startedAt: p.started_at,
                  endedAt: p.ended_at,
                  status: p.status,
                  pauses: p.pauses || [],
                  createdAt: p.created_at,
                  updatedAt: p.updated_at,
                };
              });
            }

            const studyRevisions = { ...get().studyRevisions };
            if (revRes?.data) {
              revRes.data.forEach((r) => {
                const list = studyRevisions[r.record_id] || [];
                if (!list.some((existing) => existing.id === r.id)) {
                  list.push({
                    id: r.id,
                    recordId: r.record_id,
                    recordType: r.record_type,
                    userId: r.user_id,
                    fieldName: r.field_name,
                    previousValue: r.previous_value,
                    newValue: r.new_value,
                    editedAt: r.edited_at,
                  });
                }
                studyRevisions[r.record_id] = list;
              });
            }

            set({
              studySessions,
              studyBlocks,
              studyPhases,
              studyRevisions,
              studySyncStatus: 'synced',
              studySyncError: null,
            });

            // CRITICAL: NEVER call initOrResumeStudyState() if user is already actively in a study session in the UI!
            const isMidSession = get().activeStudySessionId && get().studyWorkflowStep && get().studyWorkflowStep !== 'setup';
            if (!isMidSession) {
              get().initOrResumeStudyState();
            }

            // Backfill any local-only records to Supabase in the background
            get().syncAllLocalStudyDataToSupabase();
          }
        } catch (studyErr) {
          console.warn('Study Mode data fetch fallback:', studyErr);
          const isMidSession = get().activeStudySessionId && get().studyWorkflowStep && get().studyWorkflowStep !== 'setup';
          if (!isMidSession) {
            get().initOrResumeStudyState();
          }
        }

        // Migrate last 7 days to the independent negative model
        const today = new Date();
        for (let i = 0; i < 7; i++) {
          const date = format(addDays(today, -i), 'yyyy-MM-dd');
          get().recalcEarnings(date);
        }
      },

      // ── Supabase: Push individual records ───────────────────────────────────
      syncTaskToSupabase: async (task) => {
        try {
          const user = await getUser();
          if (!user) return;

          const sanitizeDate = (val) => {
            if (!val || val === 'unassigned' || val === 'null' || val === 'undefined') return null;
            return val;
          };

          const cleanLogDate = sanitizeDate(task.logDate);
          const cleanOriginalDate = sanitizeDate(task.originalDate) || cleanLogDate || todayStr();
          const cleanPlannedDate = sanitizeDate(task.plannedDate) || cleanLogDate;
          const cleanPostponedDate = sanitizeDate(task.postponedToDate);

          if (cleanLogDate) {
            try {
              await supabase.from('daily_logs').upsert({
                date: cleanLogDate,
                user_id: user.id,
                approval_state: 'draft',
              }, { onConflict: 'date,user_id' });
            } catch (_) {}
          }

          const validTypes = ['normal', 'power', 'kickass', 'uncritical'];
          const cleanType = validTypes.includes(task.type) ? task.type : 'normal';

          const validStatuses = ['finished', 'partly_done', 'missed', 'postponed_tomorrow', 'postponed_later', 'cancelled'];
          const cleanStatus = validStatuses.includes(task.status) ? task.status : 'missed';

          let payload = {
            id: task.id,
            user_id: user.id,
            log_date: cleanLogDate,
            name: task.name || task.title || 'Untitled Task',
            tag: task.tag || null,
            type: cleanType,
            weight: Number(task.weight ?? 1.0),
            damage: Number(task.damage ?? 0.0),
            recurrence: task.recurrence || 'none',
            status: cleanStatus,
            completion_percentage: Number(task.completionPercentage ?? 0),
            original_date: cleanOriginalDate,
            delay_count: Number(task.delayCount || 0),
            calendar_sync: task.calendarSync || false,
            time_block_enabled: task.timeBlockEnabled || false,
            time_block_start: task.timeBlockStart || null,
            time_block_end: task.timeBlockEnd || null,
            has_bonus: task.hasBonus || false,
            is_core_discipline: task.isCoreDiscipline || false,
            core_discipline_id: task.coreDisciplineId || null,
            audit_notes: task.auditNotes || '',
            postponed_to_date: cleanPostponedDate,
            deadline: task.deadline || null,
            importance: sanitizeBinaryLevel(task.importance),
            urgency: sanitizeBinaryLevel(task.urgency),
            priority: sanitizeBinaryLevel(task.priority),
            estimated_duration: task.estimatedDuration || null,
            notes: task.notes || null,
            created_at: task.createdAt || new Date().toISOString(),
            completed_at: task.completedAt || null,
            planned_date: cleanPlannedDate,
            committed_percentage: Number(task.committedPercentage ?? 1.0),
            activity_log: Array.isArray(task.activityLog) ? task.activityLog : [],
            is_basket_task: task.isBasketTask ?? true,
            is_day_only: task.isDayOnly ?? false,
          };

          // Strip known missing columns before sending HTTP request
          window._knownMissingTaskCols?.forEach((col) => {
            delete payload[col];
          });

          for (let attempt = 0; attempt < 8; attempt++) {
            const { error } = await supabase.from('tasks').upsert(payload);
            if (!error) break;

            const match = error.message?.match(/Could not find the '([^']+)' column/i);
            if (match && match[1]) {
              const badCol = match[1];
              if (!window._knownMissingTaskCols) window._knownMissingTaskCols = new Set();
              window._knownMissingTaskCols.add(badCol);
              delete payload[badCol];
              continue;
            }

            if (attempt === 0) {
              delete payload.is_basket_task;
              delete payload.is_day_only;
              delete payload.committed_percentage;
              delete payload.activity_log;
            } else if (attempt === 1) {
              delete payload.created_at;
              delete payload.planned_date;
              delete payload.deadline;
              delete payload.importance;
              delete payload.urgency;
              delete payload.priority;
              delete payload.estimated_duration;
              delete payload.notes;
            } else {
              console.error('Task upsert error:', error);
              break;
            }
          }
        } catch (err) {
          console.error('sync exception:', err);
        }
      },

      syncCoreDisciplineToSupabase: async (cd) => {
        const user = await getUser();
        if (!user) return;
        const { error } = await supabase.from('core_disciplines').upsert({
          id: cd.id, user_id: user.id, name: cd.name,
          tag: cd.tag, type: cd.type, weight: cd.weight,
          damage: cd.damage, active: cd.active ?? true
        });
        if (error) {
          console.error('Core Discipline Sync Error:', error);
          throw error;
        }
      },

      syncLogToSupabase: async (date, log, immediate = false) => {
        const user = await getUser();
        if (!user) return;

        const doUpsert = async () => {
          let learnedNotes = log.learnedNotes || '';
          let learnedSourceUrl = log.learnedSourceUrl || '';
          if (Array.isArray(log.learnings) && log.learnings.length > 0) {
            const texts = log.learnings.map(l => l.text).filter(Boolean).join('\n---\n');
            if (texts) learnedNotes = texts;
            const firstUrl = log.learnings.find(l => l.url)?.url;
            if (firstUrl) learnedSourceUrl = firstUrl;
          }

          try {
            await supabase.from('daily_logs').upsert({
              date,
              user_id: user.id,
              highlight: log.highlight || '',
              learned_notes: learnedNotes,
              learned_source_url: learnedSourceUrl,
              reflection: log.reflection || '',
              epiphany: log.epiphany || '',
              is_epiphany_visible: log.isEpiphanyVisible || false,
              is_locked: log.isLocked || false,
              approval_state: log.approvalState || 'draft',
            }, { onConflict: 'date,user_id' });
          } catch (err) {
            console.warn('syncLogToSupabase error:', err);
          }
        };

        if (immediate) {
          if (window._logSyncTimers?.[date]) {
            clearTimeout(window._logSyncTimers[date]);
            delete window._logSyncTimers[date];
          }
          await doUpsert();
          return;
        }

        if (!window._logSyncTimers) window._logSyncTimers = {};
        if (window._logSyncTimers[date]) {
          clearTimeout(window._logSyncTimers[date]);
        }
        window._logSyncTimers[date] = setTimeout(doUpsert, 800);
      },

      syncEarningsToSupabase: async (date, earningsData) => {
        try {
          const user = await getUser();
          if (!user) return;
          const { settings, remunerationResetBefore } = get();
          const existingLocal = get().earnings?.[date];
          const isCleared = Boolean(earningsData.claimed) || Boolean(existingLocal?.claimed) || isDateClearedByReset(date, remunerationResetBefore);

          const safeData = {
            ...earningsData,
            claimed: isCleared,
            amount_received: isCleared ? Number(earningsData.R_calc ?? 0) : Number(earningsData.amount_received ?? 0),
          };

          await upsertEarningsRowsWithFallback([{ date, data: safeData }], user.id, settings);
        } catch (err) {
          console.error('syncEarnings exception:', err);
        }
      },

      // ── Daily Log CRUD ───────────────────────────────────────────────────────
      updateDailyLog: (date, updates) => {
        const cleanUpdates = { ...updates };
        if (cleanUpdates.learnings && Array.isArray(cleanUpdates.learnings)) {
          const texts = cleanUpdates.learnings.map(l => l.text).filter(Boolean).join('\n---\n');
          const firstUrl = cleanUpdates.learnings.find(l => l.url)?.url || '';
          cleanUpdates.learnedNotes = texts;
          cleanUpdates.learnedSourceUrl = firstUrl;
        }

        set((state) => {
          const prevLog = state.dailyLogs[date] ?? {};
          const newLog = {
            highlight: '', learnedNotes: '', learnedSourceUrl: '',
            reflection: '', epiphany: '', isEpiphanyVisible: false,
            isLocked: false, approvalState: 'draft', createdAt: new Date().toISOString(),
            ...prevLog,
            ...cleanUpdates,
            updatedAt: new Date().toISOString(),
          };
          get().syncLogToSupabase(date, newLog);
          return { dailyLogs: { ...state.dailyLogs, [date]: newLog } };
        });
      },

      initDay: (date) => {
        const { dailyLogs, coreDisciplines, tasks, updateDailyLog, addTask } = get();
        if (!dailyLogs[date]) updateDailyLog(date, { createdAt: new Date().toISOString() });

        const existingTasks = tasks[date] ?? [];

        // 1. Deduplicate existing core discipline tasks (keep first, remove others)
        const seenCoreIds = new Set();
        const duplicatesToDelete = [];
        const uniqueTasks = [];

        existingTasks.forEach((t) => {
          if (t.isCoreDiscipline && t.coreDisciplineId) {
            if (seenCoreIds.has(t.coreDisciplineId)) {
              duplicatesToDelete.push(t);
            } else {
              seenCoreIds.add(t.coreDisciplineId);
              uniqueTasks.push(t);
            }
          } else {
            uniqueTasks.push(t);
          }
        });

        if (duplicatesToDelete.length > 0) {
          const idsToDelete = duplicatesToDelete.map((t) => t.id);
          set((state) => ({
            tasks: {
              ...state.tasks,
              [date]: uniqueTasks,
            },
          }));
          getUser().then((user) => {
            if (user) {
              supabase
                .from('tasks')
                .delete()
                .in('id', idsToDelete)
                .eq('user_id', user.id)
                .then(() => {
                  get().recalcEarnings(date);
                })
                .catch((err) => console.error('Failed to delete duplicates in DB:', err));
            }
          });
        }

        // 2. Inject only disciplines not already present
        const currentTasks = get().tasks[date] ?? [];
        const injectedIds = new Set(
          currentTasks.filter((t) => t.isCoreDiscipline).map((t) => t.coreDisciplineId)
        );
        const missing = coreDisciplines.filter((cd) => cd.active !== false && !injectedIds.has(cd.id));
        if (missing.length > 0) {
          const injected = injectCoreDisciplines(missing, date);
          injected.forEach((t) => addTask(date, t));
        }

        // 3. Inject postponed_later tasks from all past days targeting this date
        // Include cancelled tasks in the key set so they act as tombstones blocking re-injection
        const allExistingForDate = tasks[date] ?? [];
        const existingTaskKeys = new Set(allExistingForDate.map((t) => t.name + '|' + (t.originalDate ?? '')));
        // Also key by name+date to block recurring injection specifically
        allExistingForDate.filter(t => t.status === 'cancelled').forEach(t => existingTaskKeys.add(t.name + '|' + date));
        const allTasks = get().tasks;
        Object.entries(allTasks).forEach(([pastDate, pastTasks]) => {
          if (pastDate >= date) return; // only look at past days
          (pastTasks ?? []).forEach((t) => {
            if (t.status === 'postponed_later' && t.postponedToDate === date) {
              const key = t.name + '|' + (t.originalDate ?? pastDate);
              if (!existingTaskKeys.has(key)) {
                existingTaskKeys.add(key);
                const currentTasks = get().tasks[date] ?? [];
                if (!currentTasks.some(ct => ct.name === t.name && ct.originalDate === (t.originalDate ?? pastDate))) {
                  addTask(date, {
                    ...t,
                    id: crypto.randomUUID(),
                    logDate: date,
                    status: 'missed',
                    delayCount: (t.delayCount ?? 0) + 1,
                    rolloverType: 'postponed_rollover',
                    rolloverBadge: 'red',
                    postponedToDate: null,
                    auditNotes: '', // Fresh notes for the new day
                    originalDate: t.originalDate ?? pastDate,
                  });
                }
              }
            } else if (!t.isCoreDiscipline && t.recurrence && t.recurrence !== 'none' && t.status !== 'cancelled') {
              // Skip cancelled tasks — they are tombstones, not sources for new recurrences
              let shouldRecur = false;
              if (t.recurrence === 'daily' && pastDate === format(addDays(new Date(date + 'T00:00:00'), -1), 'yyyy-MM-dd')) {
                shouldRecur = true;
              } else if (t.recurrence === 'weekdays') {
                const targetDay = new Date(date + 'T00:00:00').getDay();
                if (targetDay >= 1 && targetDay <= 5) {
                  const daysToSubtract = targetDay === 1 ? 3 : 1;
                  if (pastDate === format(addDays(new Date(date + 'T00:00:00'), -daysToSubtract), 'yyyy-MM-dd')) {
                    shouldRecur = true;
                  }
                }
              } else if (t.recurrence === 'weekly' && pastDate === format(addDays(new Date(date + 'T00:00:00'), -7), 'yyyy-MM-dd')) {
                shouldRecur = true;
              } else if (t.recurrence === 'monthly') {
                const oneMonthAgo = new Date(date + 'T00:00:00');
                oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);
                if (pastDate === format(oneMonthAgo, 'yyyy-MM-dd')) {
                  shouldRecur = true;
                }
              }

              if (shouldRecur) {
                const key = t.name + '|' + date;
                if (!existingTaskKeys.has(key)) {
                  existingTaskKeys.add(key);
                  const currentTasks = get().tasks[date] ?? [];
                  if (!currentTasks.some(ct => ct.name === t.name && ct.rolloverType === 'recurring')) {
                    addTask(date, {
                      ...t,
                      id: crypto.randomUUID(),
                      logDate: date,
                      status: 'missed',
                      completionPercentage: 0,
                      delayCount: 0,
                      rolloverType: 'recurring',
                      rolloverBadge: 'blue',
                      postponedToDate: null,
                      auditNotes: '', // Fresh notes for the new recurrence cycle
                      originalDate: date, // reset originalDate for the new recurrence cycle
                    });
                  }
                }
              }
            }
          });
        });
      },

      // ── Task CRUD ────────────────────────────────────────────────────────────
      getTasksForDate: (date) => (get().tasks[date] ?? []).filter(t => t && t.status !== 'cancelled'),

      getTaskBasket: () => {
        const { tasks, coreDisciplines = [] } = get();
        const allTasks = Object.values(tasks).flat().filter(Boolean);

        // Group by task chain key (name + originalDate) to find the latest instance of each task chain
        const chainMap = new Map();

        for (const t of allTasks) {
          if (!t.id) continue;

          // 1. Exclude day-only operational tasks created inside Dawn Alignment window
          if (t.isDayOnly === true) continue;

          // 2. Exclude cancelled tasks
          if (t.status === 'cancelled') continue;

          // 3. Exclude core disciplines
          if (t.isCoreDiscipline || t.coreDisciplineId || t.rolloverType === 'core_discipline') continue;
          if (coreDisciplines.some((cd) => cd.id === t.coreDisciplineId || (cd.name && t.name && cd.name.trim().toLowerCase() === t.name.trim().toLowerCase()))) continue;

          const nameKey = (t.name || t.title || '').trim().toLowerCase();
          const origKey = t.originalDate || t.plannedDate || t.logDate || t.id;
          const key = `${nameKey}|${origKey}`;

          const existing = chainMap.get(key);
          if (!existing) {
            chainMap.set(key, t);
          } else {
            // Compare dates/timestamps to keep only the latest instance in the chain
            const dateExisting = existing.logDate || existing.plannedDate || existing.createdAt || '';
            const dateCurrent = t.logDate || t.plannedDate || t.createdAt || '';

            if (dateCurrent > dateExisting) {
              chainMap.set(key, t);
            } else if (dateCurrent === dateExisting) {
              if ((t.delayCount ?? 0) > (existing.delayCount ?? 0) || t.status === 'finished' || t.status === 'completed') {
                chainMap.set(key, t);
              }
            }
          }
        }

        // Return only active (uncompleted) latest task instances
        const result = [];
        for (const t of chainMap.values()) {
          const isFinished = t.status === 'finished' || t.status === 'completed' || (t.completionPercentage != null && t.completionPercentage >= 1);
          if (!isFinished) {
            result.push(t);
          }
        }
        return result;
      },

      getArchivedTasks: () => {
        const { tasks, coreDisciplines = [] } = get();
        const allTasks = Object.values(tasks).flat().filter(Boolean);

        const chainMap = new Map();

        for (const t of allTasks) {
          if (!t.id) continue;

          if (t.isDayOnly === true) continue;
          if (t.status === 'cancelled') continue;

          if (t.isCoreDiscipline || t.coreDisciplineId || t.rolloverType === 'core_discipline') continue;
          if (coreDisciplines.some((cd) => cd.id === t.coreDisciplineId || (cd.name && t.name && cd.name.trim().toLowerCase() === t.name.trim().toLowerCase()))) continue;

          const nameKey = (t.name || t.title || '').trim().toLowerCase();
          const origKey = t.originalDate || t.plannedDate || t.logDate || t.id;
          const key = `${nameKey}|${origKey}`;

          const existing = chainMap.get(key);
          if (!existing) {
            chainMap.set(key, t);
          } else {
            const dateExisting = existing.logDate || existing.plannedDate || existing.createdAt || '';
            const dateCurrent = t.logDate || t.plannedDate || t.createdAt || '';

            if (dateCurrent > dateExisting) {
              chainMap.set(key, t);
            } else if (dateCurrent === dateExisting) {
              if ((t.delayCount ?? 0) > (existing.delayCount ?? 0) || t.status === 'finished' || t.status === 'completed') {
                chainMap.set(key, t);
              }
            }
          }
        }

        // Return only finished/completed latest task instances
        const result = [];
        for (const t of chainMap.values()) {
          const isFinished = t.status === 'finished' || t.status === 'completed' || (t.completionPercentage != null && t.completionPercentage >= 1);
          if (isFinished) {
            result.push(t);
          }
        }
        return result;
      },

      assignTaskToToday: (taskId, targetDate = todayStr(), committedPct = 1.0) => {
        const { tasks, syncTaskToSupabase, initDay, recalcEarnings } = get();
        
        let targetTask = null;
        let oldKey = null;
        for (const [key, tList] of Object.entries(tasks)) {
          const found = (tList ?? []).find((t) => t && t.id === taskId);
          if (found) {
            targetTask = found;
            oldKey = key;
            break;
          }
        }

        if (!targetTask) return;

        initDay(targetDate);

        const newLogEntry = {
          timestamp: new Date().toISOString(),
          action: `Committed ${Math.round(committedPct * 100)}% to ${targetDate}`,
          committedPercentage: committedPct,
          date: targetDate,
        };

        const updatedTask = {
          ...targetTask,
          logDate: targetDate,
          plannedDate: targetDate,
          originalDate: targetTask.originalDate || targetDate,
          committedPercentage: committedPct,
          isBasketTask: targetTask.isBasketTask ?? true,
          activityLog: [...(targetTask.activityLog || []), newLogEntry],
        };

        set((state) => {
          const oldList = (state.tasks[oldKey] ?? []).filter((t) => t && t.id !== taskId);
          const newList = [...(state.tasks[targetDate] ?? []).filter((t) => t && t.id !== taskId), updatedTask];
          const newTasks = {
            ...state.tasks,
            [oldKey]: oldList,
            [targetDate]: newList,
          };
          syncToICSServer(newTasks);
          return { tasks: newTasks };
        });

        syncTaskToSupabase(updatedTask);
        recalcEarnings(targetDate);
      },

      addTask: (date, task) => {
        const id = task.id ?? crypto.randomUUID();
        const cleanDate = (date && date !== 'unassigned') ? date : null;
        const dKey = cleanDate || 'unassigned';
        const isBasketTask = task.isBasketTask ?? (!cleanDate);
        const isDayOnly = task.isDayOnly ?? (!!cleanDate);
        const fullTask = {
          importance: sanitizeBinaryLevel(task.importance),
          urgency: sanitizeBinaryLevel(task.urgency),
          priority: sanitizeBinaryLevel(task.priority),
          createdAt: new Date().toISOString(),
          ...task,
          id,
          isBasketTask,
          isDayOnly,
          logDate: cleanDate,
          plannedDate: task.plannedDate ? ((task.plannedDate !== 'unassigned') ? task.plannedDate : null) : cleanDate,
          originalDate: task.originalDate ? ((task.originalDate !== 'unassigned') ? task.originalDate : null) : (cleanDate || todayStr()),
        };
        set((state) => {
          const newTasks = {
            ...state.tasks,
            [dKey]: [...(state.tasks[dKey] ?? []), fullTask],
          };
          syncToICSServer(newTasks);
          return { tasks: newTasks };
        });
        get().syncTaskToSupabase(fullTask);
        if (cleanDate) {
          get().recalcEarnings(cleanDate);
        }
      },

      updateTask: (date, taskId, updates) => {
        const cleanDate = (date && date !== 'unassigned') ? date : null;
        const dKey = cleanDate || 'unassigned';
        const cleanUpdates = { ...updates };
        if (cleanUpdates.importance !== undefined) cleanUpdates.importance = sanitizeBinaryLevel(cleanUpdates.importance);
        if (cleanUpdates.urgency !== undefined) cleanUpdates.urgency = sanitizeBinaryLevel(cleanUpdates.urgency);
        if (cleanUpdates.priority !== undefined) cleanUpdates.priority = sanitizeBinaryLevel(cleanUpdates.priority);
        let taskToSync = null;

        set((state) => {
          let foundInDKey = (state.tasks[dKey] ?? []).some(t => t && t.id === taskId);
          let newTasks = { ...state.tasks };

          if (foundInDKey) {
            const updatedTasks = (state.tasks[dKey] ?? []).map(t => {
              if (t.id !== taskId) return t;
              const updated = { ...t, ...cleanUpdates, updatedAt: new Date().toISOString() };
              taskToSync = updated;
              return updated;
            });
            newTasks[dKey] = updatedTasks;
          } else {
            for (const [k, tList] of Object.entries(state.tasks)) {
              if ((tList ?? []).some(t => t && t.id === taskId)) {
                newTasks[k] = tList.map(t => {
                  if (t.id !== taskId) return t;
                  const updated = { ...t, ...cleanUpdates, updatedAt: new Date().toISOString() };
                  taskToSync = updated;
                  return updated;
                });
                break;
              }
            }
          }
          syncToICSServer(newTasks);
          return { tasks: newTasks };
        });

        if (taskToSync) {
          get().syncTaskToSupabase(taskToSync);
        }
        if (cleanDate) get().recalcEarnings(cleanDate);
      },

      deleteTask: async (date, taskId) => {
        const taskToDelete = (get().tasks[date] ?? []).find(t => t.id === taskId);
        const isRecurring = taskToDelete?.recurrence && taskToDelete.recurrence !== 'none';

        if (isRecurring) {
          // Soft-delete: mark as cancelled so it acts as a tombstone for initDay injection checks.
          // This prevents the task from being re-injected on future refreshes.
          const cancelled = { ...taskToDelete, status: 'cancelled' };
          set((state) => ({
            tasks: {
              ...state.tasks,
              // Keep the cancelled record in state so existingTaskKeys picks it up, but UI filters it out
              [date]: (state.tasks[date] ?? []).map(t => t.id === taskId ? cancelled : t),
            },
          }));
          try {
            const user = await getUser();
            if (user) {
              // Simple UPDATE — only flip the status, leave all other columns intact
              const { error } = await supabase
                .from('tasks')
                .update({ status: 'cancelled' })
                .eq('id', taskToDelete.id)
                .eq('user_id', user.id);
              if (error) console.error('Failed to soft-delete task:', error);
            }
          } catch (err) {
            console.error('Soft-delete exception:', err);
          }
        } else {
          // Hard-delete non-recurring tasks
          set((state) => ({
            tasks: {
              ...state.tasks,
              [date]: (state.tasks[date] ?? []).filter(t => t.id !== taskId),
            },
          }));
          if (taskToDelete?.calendarSync) removeFromICSServer(taskId);
          try {
            const user = await getUser();
            if (user) {
              const { error } = await supabase.from('tasks').delete().eq('id', taskId).eq('user_id', user.id);
              if (error) {
                console.error('Failed to delete task:', error);
                alert('DB Delete Error: ' + error.message);
              }
            }
          } catch (err) {
            console.error('Delete exception:', err);
            alert('Delete exception: ' + err.message);
          }
        }

        get().recalcEarnings(date);
      },

      // ── Core Disciplines ──────────────────────────────────────────────────────
      // F5 FIX: await Supabase write BEFORE updating local state.
      // Previously, local state updated first → initDay injected tasks with a
      // coreDisciplineId that didn't exist in Supabase yet → FK constraint error.
      addCoreDiscipline: async (discipline) => {
        const id = crypto.randomUUID();
        const fullDiscipline = { ...discipline, id, active: true };
        try {
          // Write to DB first — must complete before local state triggers initDay
          await get().syncCoreDisciplineToSupabase(fullDiscipline);
          // Now safe to update local state (re-render → initDay → task injection)
          set((state) => ({
            coreDisciplines: [...state.coreDisciplines, fullDiscipline],
          }));
        } catch (err) {
          alert('Failed to save Core Discipline: ' + err.message);
        }
      },

      updateCoreDiscipline: (id, updates) => {
        set((state) => {
          const updatedDisciplines = state.coreDisciplines.map(d => {
            if (d.id !== id) return d;
            const updated = { ...d, ...updates };
            get().syncCoreDisciplineToSupabase(updated);
            return updated;
          });
          return { coreDisciplines: updatedDisciplines };
        });
      },

      deleteCoreDiscipline: (id) => {
        const today = format(new Date(), 'yyyy-MM-dd');
        set((state) => {
          const newDisciplines = state.coreDisciplines.filter(d => d.id !== id);
          
          const todayTasks = state.tasks[today] ?? [];
          const tasksToDelete = todayTasks.filter(t => t.isCoreDiscipline && t.coreDisciplineId === id);
          
          let newTasksObj = state.tasks;
          if (tasksToDelete.length > 0) {
            newTasksObj = {
              ...state.tasks,
              [today]: todayTasks.filter(t => !(t.isCoreDiscipline && t.coreDisciplineId === id))
            };
            
            getUser().then(user => {
              if (user) {
                const idsToDelete = tasksToDelete.map(t => t.id);
                supabase.from('tasks').delete().in('id', idsToDelete).eq('user_id', user.id)
                  .then(({ error }) => { if (error) console.error('Failed to delete orphaned tasks:', error); });
              }
            });
          }

          return {
            coreDisciplines: newDisciplines,
            tasks: newTasksObj
          };
        });

        getUser().then(user => {
          if (user) {
            supabase.from('core_disciplines').delete().eq('id', id).eq('user_id', user.id)
              .then(({ error }) => { if (error) console.error('Failed to delete core discipline in DB:', error); });
          }
        });
        
        get().recalcEarnings(today);
      },

      // ── Earnings Engine ───────────────────────────────────────────────────────
      recalcEarnings: (date) => {
        const { tasks, earnings, settings } = get();
        const dayTasks = tasks[date] ?? [];
        const existing = earnings[date] ?? {};
        const today = todayStr();

        // For past dates that already have a snapshotted maxDailyRemuneration, preserve it.
        // For today or new dates, use the current active user settings.
        const dayMaxDaily = (date < today && existing.maxDailyRemuneration != null)
          ? Number(existing.maxDailyRemuneration)
          : Number(settings?.maxDailyRemuneration || 1000);

        const dayCurrency = (date < today && existing.currency != null)
          ? existing.currency
          : (settings?.currency || 'INR');

        const result = calculateDayEarnings(dayTasks, 0, dayMaxDaily);

        set((state) => {
          const existingEarn = state.earnings[date] ?? {};
          const isCleared = Boolean(existingEarn.claimed) || isDateClearedByReset(date, state.remunerationResetBefore);
          const expectedReceived = isCleared ? result.R_calc : (existingEarn.amount_received ?? 0);

          // Optimization: skip updating if values are already correct
          if (
            existingEarn.R_calc === result.R_calc &&
            existingEarn.D_tot === result.D_tot &&
            existingEarn.E_base === result.E_base &&
            existingEarn.M_pow === result.M_pow &&
            existingEarn.maxDailyRemuneration === dayMaxDaily &&
            existingEarn.currency === dayCurrency &&
            Boolean(existingEarn.claimed) === isCleared &&
            Math.abs(Number(existingEarn.amount_received ?? 0) - Number(expectedReceived)) <= 0.01
          ) {
            return {};
          }
          const updated = {
            ...result,
            maxDailyRemuneration: dayMaxDaily,
            currency: dayCurrency,
            claimed: isCleared,
            amount_received: expectedReceived,
            ...(existingEarn.settledAt ? { settledAt: existingEarn.settledAt } : {}),
          };
          get().syncEarningsToSupabase(date, updated);
          return { earnings: { ...state.earnings, [date]: updated } };
        });
      },

      setEarningsClaimed: (date, claimed) => {
        set((state) => ({
          earnings: { ...state.earnings, [date]: { ...(state.earnings[date] ?? {}), claimed } },
        }));
      },

      // ── Rollover Logic ────────────────────────────────────────────────────────
      // F4 FIX: Deduplicate rollover tasks — if Submit Day is pressed multiple
      // times, guard against duplicate rollovers landing in the target date.
      processRollovers: (fromDate) => {
        const { tasks, addTask } = get();
        const toDate = format(addDays(new Date(fromDate + 'T00:00:00'), 1), 'yyyy-MM-dd');
        const rollovers = generateRollovers(tasks[fromDate] ?? [], toDate);
        const existingInTarget = tasks[toDate] ?? [];

        rollovers.forEach(t => {
          // Skip if a task with the same original origin + name already exists in target
          const isDuplicate = existingInTarget.some(
            existing =>
              existing.name === t.name &&
              (existing.originalDate === t.originalDate ||
               (existing.coreDisciplineId && existing.coreDisciplineId === t.coreDisciplineId))
          );
          if (!isDuplicate) addTask(toDate, t);
        });
      },

      // ── Chronicle helpers ──────────────────────────────────────────────────────
      getDayStatus: (date) => {
        const { dailyLogs, tasks } = get();
        return getDayStatus(dailyLogs[date], tasks[date] ?? []);
      },

      getEarningsHistory: (days = 30) => {
        const { earnings } = get();
        return Array.from({ length: days }, (_, i) => {
          const date = format(addDays(new Date(), -(days - 1 - i)), 'yyyy-MM-dd');
          return {
            date, label: format(new Date(date + 'T00:00:00'), 'MMM d'),
            R_calc: earnings[date]?.R_calc ?? 0, E_base: earnings[date]?.E_base ?? 0,
            D_tot: earnings[date]?.D_tot ?? 0, M_pow: earnings[date]?.M_pow ?? 1,
            P_base: earnings[date]?.P_base ?? 0, P_potential: earnings[date]?.P_potential ?? 0,
          };
        });
      },

      getTasksHistory: (days = 30) => {
        const { tasks } = get();
        return Array.from({ length: days }, (_, i) => {
          const date = format(addDays(new Date(), -(days - 1 - i)), 'yyyy-MM-dd');
          return { date, label: format(new Date(date + 'T00:00:00'), 'MMM d'), tasks: tasks[date] || [] };
        });
      },

      searchEntries: (query) => {
        const { tasks, dailyLogs } = get();
        return searchJournalEntries(tasks, dailyLogs, query);
      },

      // ── Calendar Token (F1) ───────────────────────────────────────────────────
      generateCalendarToken: async () => {
        const user = await getUser();
        if (!user) return;
        const newToken = crypto.randomUUID();
        const { error } = await supabase
          .from('profiles')
          .upsert({ id: user.id, calendar_token: newToken }, { onConflict: 'id' });
        if (!error) set({ calendarToken: newToken });
        return newToken;
      },

      // ── Pending Remuneration (F2.1) ───────────────────────────────────────────
      getPendingRemuneration: () => {
        const { earnings, remunerationResetBefore } = get();
        const today = format(new Date(), 'yyyy-MM-dd');
        return computePendingRemuneration(earnings, today, remunerationResetBefore);
      },

      resetPendingBalance: async () => {
        const user = await getUser();
        const resetBefore = todayStr();
        const effectiveResetBefore = maxIsoDate(get().remunerationResetBefore, resetBefore);
        const { pendingDays } = get().getPendingRemuneration();
        const allEarnings = get().earnings || {};

        const daysToReset = new Map(pendingDays);
        Object.entries(allEarnings).forEach(([date, data]) => {
          if (date < effectiveResetBefore && data && !data.claimed) {
            daysToReset.set(date, data);
          }
        });

        const nowIso = new Date().toISOString();
        const localUpdates = {};
        const dbRows = [];

        for (const [date, data] of daysToReset.entries()) {
          const rCalc = parseFloat(data?.R_calc || 0);
          const mergedData = {
            ...data,
            R_calc: rCalc,
            claimed: true,
            amount_received: rCalc,
            settledAt: nowIso,
          };
          localUpdates[date] = mergedData;
          dbRows.push({ date, data: mergedData });
        }

        if (user) {
          const [earningsRes, authRes] = await Promise.all([
            dbRows.length > 0
              ? upsertEarningsRowsWithFallback(dbRows, user.id, get().settings)
              : Promise.resolve({ error: null }),
            supabase.auth.updateUser({
              data: { remuneration_reset_before: effectiveResetBefore },
            }).catch((err) => ({ error: err })),
          ]);

          if (earningsRes?.error && authRes?.error) {
            console.error('resetPendingBalance DB error:', earningsRes.error);
            alert('Failed to reset balance: ' + earningsRes.error.message);
            return;
          }
        }

        set((state) => {
          const newEarnings = { ...state.earnings };
          Object.entries(localUpdates).forEach(([d, up]) => {
            newEarnings[d] = { ...(newEarnings[d] || {}), ...up };
          });
          return {
            earnings: newEarnings,
            remunerationResetBefore: effectiveResetBefore,
          };
        });
      },

      settleUp: async (amountReceived) => {
        const user = await getUser();
        if (!user) return;

        const { totalPending, pendingDays } = get().getPendingRemuneration();
        if (pendingDays.length === 0) return;

        let remaining = Math.max(0, amountReceived || 0);
        const settlingAll = Math.abs(remaining - totalPending) < 0.01 || totalPending <= 0;
        const nowIso = new Date().toISOString();

        const localUpdates = {};
        const dbRows = [];

        for (const [date, data] of pendingDays) {
          const alreadyReceived = parseFloat(data.amount_received || 0);
          const rCalc = parseFloat(data.R_calc || 0);
          const dueForDay = rCalc - alreadyReceived;

          let applying = 0;
          let nowClaimed = false;
          let newReceived = alreadyReceived;

          if (settlingAll) {
            applying = dueForDay;
            newReceived = rCalc;
            nowClaimed = true;
          } else {
            // Partial settlement: only apply to positive days
            if (dueForDay <= 0 || remaining <= 0) continue;
            applying = Math.min(dueForDay, remaining);
            newReceived = alreadyReceived + applying;
            nowClaimed = Math.abs(newReceived - rCalc) < 0.01;
            remaining -= applying;
          }

          const updatedDay = {
            ...data,
            R_calc: rCalc,
            claimed: nowClaimed,
            amount_received: newReceived,
            settledAt: nowIso,
          };
          localUpdates[date] = { claimed: nowClaimed, amount_received: newReceived, settledAt: nowIso };
          dbRows.push({ date, data: updatedDay });
        }

        if (dbRows.length === 0) return;

        const { error } = await upsertEarningsRowsWithFallback(dbRows, user.id, get().settings);

        if (error) {
          console.error('settleUp DB error:', error);
          alert('Failed to save settlement: ' + error.message);
          return;
        }

        let nextResetBefore = get().remunerationResetBefore;
        if (settlingAll && totalPending <= 0) {
          nextResetBefore = maxIsoDate(nextResetBefore, todayStr());
          supabase.auth.updateUser({ data: { remuneration_reset_before: nextResetBefore } }).catch(() => {});
        }

        // Only update local state after DB confirms success
        set((state) => {
          const newEarnings = { ...state.earnings };
          Object.entries(localUpdates).forEach(([date, updates]) => {
            newEarnings[date] = { ...newEarnings[date], ...updates };
          });
          return {
            earnings: newEarnings,
            remunerationResetBefore: nextResetBefore,
          };
        });
      },
    }),
    {
      name: 'stronger-storage',
      storage: createJSONStorage(() => localStorage),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        if (state.tasks) {
          let changed = false;
          const newTasks = {};
          for (const [k, list] of Object.entries(state.tasks)) {
            if (!Array.isArray(list)) {
              newTasks[k] = list;
              continue;
            }
            newTasks[k] = list.map((t) => {
              if (!t) return t;
              const newImp = sanitizeBinaryLevel(t.importance);
              const newUrg = sanitizeBinaryLevel(t.urgency);
              const newPri = sanitizeBinaryLevel(t.priority);
              if (t.importance !== newImp || t.urgency !== newUrg || t.priority !== newPri) {
                changed = true;
                return { ...t, importance: newImp, urgency: newUrg, priority: newPri };
              }
              return t;
            });
          }
          if (changed) {
            state.tasks = newTasks;
          }
        }
        if (state.earnings) {
          const normalized = normalizeClearedEarningsMap(state.earnings, state.remunerationResetBefore);
          if (normalized.changed) {
            state.earnings = normalized.earnings;
          }
        }
      },
    }
  )
);

export default useStore;
