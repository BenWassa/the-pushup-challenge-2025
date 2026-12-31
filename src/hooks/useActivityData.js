import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyActivityOperation,
  createActivityRepository,
  createAddOperation,
  createChangeOperation,
  recordAtRevision,
} from '../data/activityRepository.js';
import { createActivityOutbox, friendlyError } from '../data/activityOutbox.js';
import { classifyChallengeDate, createChallengeModel } from '../utils/challengeModel.js';
import { moveDate } from '../utils/heatmap.js';
import { CHALLENGES, toLocalDate } from '../utils/challenges.js';
import { createMemoryRepository } from '../data/memoryRepository.js';

const localEmulatorEnabled = () =>
  import.meta.env.VITE_USE_FIREBASE_EMULATORS === 'true' &&
  typeof window !== 'undefined' &&
  ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
const journalStorage = () => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

/** Show unconfirmed operations on top of confirmed records so taps feel instant. */
function withOptimistic(records, items, year) {
  const operations = items.filter((item) => item.year === year);
  if (operations.length === 0) return records;
  const byId = new Map(records.map((record) => [record.id, record]));
  for (const { operation } of operations) {
    try {
      const next = applyActivityOperation(byId.get(operation.id), operation);
      if (next.deleted) byId.delete(operation.id);
      else byId.set(operation.id, next);
    } catch {
      // A stale or conflicting operation is shown as-is by the error flow, never guessed here.
    }
  }
  return [...byId.values()];
}

// Without site storage a set cannot be kept safe, so logging is refused rather than risked.
const BLOCKED_STORAGE = Object.freeze({ length: 0, key: () => null, getItem: () => null });
const NOT_LOADED = { scope: null, records: [], readError: '' };
const NOTHING_WAITING = {
  saveState: 'idle',
  error: '',
  pendingOperation: null,
  unsaved: [],
  unsavable: [],
  shown: [],
};

export function useActivityData({
  db,
  user,
  isDemoMode,
  year,
  timeZone = 'America/Toronto',
  rollingToday,
  now, // fixed clock for fictional demo fixtures only; real sessions use the current time
}) {
  const ownerUid = user?.uid;
  const enabled =
    isDemoMode || localEmulatorEnabled() || import.meta.env.VITE_ENABLE_V2_CLOUD === 'true';
  const repository = useMemo(() => {
    if (!ownerUid || !enabled || (!isDemoMode && !db)) return null;
    return isDemoMode
      ? createMemoryRepository(ownerUid, year)
      : createActivityRepository(db, ownerUid, year);
  }, [db, ownerUid, isDemoMode, year, enabled]);
  // Only January windows need an additional owner-scoped, read-only subscription.
  // Never run a second write journal or mix prior-year records into annual totals.
  const previousYear = rollingToday && Number(moveDate(rollingToday, -29).slice(0, 4));
  const previousRepository = useMemo(() => {
    if (
      !repository ||
      previousYear === year ||
      !previousYear ||
      Number(rollingToday.slice(0, 4)) !== year
    )
      return null;
    return isDemoMode
      ? createMemoryRepository(ownerUid, previousYear)
      : createActivityRepository(db, ownerUid, previousYear);
  }, [repository, previousYear, year, rollingToday, isDemoMode, ownerUid, db]);
  // The outbox belongs to the owner, not to the year on screen, so a set logged just before
  // midnight on 31 December keeps being saved to its own year after the app moves on.
  const outbox = useMemo(() => {
    if (!ownerUid || !enabled || (!isDemoMode && !db)) return null;
    return createActivityOutbox({
      ownerUid,
      projectId: db?.app?.options?.projectId || 'demo',
      storage: isDemoMode ? null : (journalStorage() ?? BLOCKED_STORAGE),
      repositoryFor: (target) =>
        isDemoMode
          ? createMemoryRepository(ownerUid, target)
          : createActivityRepository(db, ownerUid, target),
      isOnline: () => typeof navigator === 'undefined' || navigator.onLine,
    });
  }, [db, ownerUid, isDemoMode, enabled]);
  const [outboxView, setOutboxView] = useState({ scope: null, ...NOTHING_WAITING });
  const waiting = outbox && outboxView.scope === outbox ? outboxView : NOTHING_WAITING;
  // Declared before the subscriptions below: they report to a started outbox.
  useEffect(() => {
    if (!outbox) return undefined;
    outbox.start((next) => setOutboxView({ scope: outbox, ...next }));
    const tick = () => outbox.tick();
    const interval = setInterval(tick, 30000);
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', tick);
      document.removeEventListener('visibilitychange', tick);
      outbox.stop();
    };
  }, [outbox]);
  const [previous, setPrevious] = useState(null);
  useEffect(() => {
    if (!previousRepository) return undefined;
    let active = true;
    const unsubscribe = previousRepository.subscribe(
      (records) => {
        if (!active) return;
        outbox?.observe(previousYear, records);
        setPrevious({ scope: previousRepository, records, error: false });
      },
      () => {
        if (active) setPrevious({ scope: previousRepository, records: [], error: true });
      }
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [previousRepository, previousYear, outbox]);
  const previousByDate =
    previousRepository && previous?.scope === previousRepository && !previous.error
      ? createChallengeModel({
          records: withOptimistic(previous.records, waiting.shown, previousYear),
          year: previousYear,
          timeZone,
          now: rollingToday,
        }).summary.byDate
      : {};
  const [subscriptionVersion, setSubscriptionVersion] = useState(0);
  const [state, setState] = useState(NOT_LOADED);
  const recordsRef = useRef({ scope: null, records: [] });
  useEffect(() => {
    if (!repository) return undefined;
    let active = true;
    const unsubscribe = repository.subscribe(
      (records) => {
        if (!active) return;
        recordsRef.current = { scope: repository, records };
        outbox?.observe(year, records);
        setState({ scope: repository, records, readError: '' });
        outbox?.ready();
      },
      (error) => {
        if (!active) return;
        setState((current) => ({
          scope: repository,
          records: current.scope === repository ? current.records : [],
          readError: friendlyError(error),
        }));
      }
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [repository, outbox, year, subscriptionVersion]);

  const current = state.scope === repository ? state : NOT_LOADED;
  const loading = Boolean(repository) && state.scope !== repository;
  const displayRecords = useMemo(
    () => (repository ? withOptimistic(current.records, waiting.shown, year) : []),
    [repository, current.records, waiting.shown, year]
  );

  // The app's calendar decides the current year, so writing and the year on screen agree.
  const canWrite =
    Boolean(repository) &&
    !loading &&
    !current.readError &&
    year === Number((rollingToday ?? toLocalDate(now ?? new Date(), timeZone)).slice(0, 4));

  const add = useCallback(
    ({ amount }) => {
      if (!canWrite || !outbox) return Promise.resolve(false);
      // Date the set when it is tapped. The screen can be up to half a minute behind midnight.
      let operation;
      try {
        const localDate = toLocalDate(now ?? Date.now(), timeZone);
        const challengeYear = Number(localDate.slice(0, 4));
        const { phase } = classifyChallengeDate(localDate, timeZone);
        operation = createAddOperation(
          { amount, localDate, phase, challengeYear, timeZone },
          ownerUid,
          challengeYear
        );
      } catch (error) {
        outbox.refuse(error);
        return Promise.resolve(false);
      }
      const { challengeYear, localDate } = operation.record;
      return outbox.accept(operation, challengeYear, localDate);
    },
    [canWrite, outbox, ownerUid, timeZone, now]
  );
  const change = useCallback(
    (type, id, viewedRevision, amount) => {
      if (!canWrite || !outbox) return Promise.resolve(false);
      const { scope, records } = recordsRef.current;
      try {
        // Read the queue directly: an earlier tap may not have been drawn yet.
        const view = withOptimistic(
          scope === repository ? records : [],
          outbox.getState().shown,
          year
        );
        const record = recordAtRevision(view, id, viewedRevision);
        return outbox.accept(createChangeOperation(type, record, amount), year, record.localDate);
      } catch (error) {
        outbox.refuse(error);
        return Promise.resolve(false);
      }
    },
    [canWrite, outbox, repository, year]
  );
  const edit = useCallback(
    (id, amount, viewedRevision) => change('edit', id, viewedRevision, amount),
    [change]
  );
  const remove = useCallback(
    (id, viewedRevision) => change('remove', id, viewedRevision),
    [change]
  );
  const retry = useCallback(() => {
    if (!repository) return;
    // Nothing waiting, or the list itself failed to load: read the records again.
    if (current.readError || !waiting.pendingOperation) {
      setState(NOT_LOADED);
      setSubscriptionVersion((value) => value + 1);
    }
    outbox?.retry();
  }, [repository, outbox, current.readError, waiting.pendingOperation]);
  const discardPending = useCallback(() => outbox?.discardPending(), [outbox]);
  const dismissUnsavable = useCallback(() => outbox?.dismissUnsavable(), [outbox]);
  return {
    ...waiting,
    error: waiting.error || current.readError,
    readError: Boolean(current.readError),
    loading,
    previousByDate,
    previousYearStatus: !previousRepository
      ? null
      : previous?.scope !== previousRepository
        ? 'loading'
        : previous.error
          ? 'error'
          : 'ready',
    records: displayRecords,
    add,
    edit,
    remove,
    retry,
    discardPending,
    dismissUnsavable,
    canWrite,
    years: [
      ...new Set([
        ...Object.keys(CHALLENGES).map(Number),
        ...[0, 1, 2].map(
          (offset) => Number(toLocalDate(new Date(), timeZone).slice(0, 4)) - offset
        ),
      ]),
    ].sort((a, b) => b - a),
    legacyHistoryPending: !isDemoMode,
    blockedReason: !enabled
      ? 'Cloud updates are awaiting release approval. Existing history has not been migrated.'
      : !canWrite
        ? 'Archived and future years are read-only.'
        : '',
  };
}
