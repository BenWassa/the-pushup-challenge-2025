import {
  clearPending,
  hasPending,
  journalKey,
  readAllPending,
  writePending,
} from './activityJournal.js';

const CONFIRMATION_LIMIT = 15000;
const SETTLE_LIMIT = 5000;

export const friendlyError = (error) => {
  if (error?.code === 'conflict' || error?.code?.startsWith('invalid-')) return error.message;
  if (error?.code === 'uncertain')
    return 'Confirmation is taking longer than expected. Retry safely; do not add the same set again.';
  if (error?.code === 'permission-denied')
    return 'This account cannot save activity. Your set has not been confirmed.';
  if (error?.code === 'unavailable' || error?.code === 'offline')
    return 'You are offline. Reconnect and retry.';
  return 'Activity could not be confirmed. Retry when your connection is available.';
};

/** firestore.rules stops accepting a year at 12:00 UTC on 1 January of the next one. */
export const isYearClosed = (year, instant) => instant >= Date.UTC(year + 1, 0, 1, 12);

const matches = (operation, record) =>
  record.id === operation.id &&
  (operation.type === 'add' || record.lastOperationId === operation.operationId);

/** Confirmed operations stay on screen only until the server's records include them. */
function pruneSettled(settled, year, records) {
  const byId = new Map(records.map((record) => [record.id, record]));
  // A removal hides its record from the list, so the last change to a set decides for that set.
  const last = new Map(settled.map((item) => [item.operation.id, item.operation]));
  return settled.filter((item) => {
    if (item.year !== year) return true;
    const { type, expectedRevision } = last.get(item.operation.id);
    const record = byId.get(item.operation.id);
    if (type === 'remove') return Boolean(record);
    return !record || (type === 'edit' && record.revision <= expectedRevision);
  });
}

/**
 * Sends one owner's changes to the server in tap order, across every year.
 *
 * Each accepted operation is journaled before it is shown and leaves the journal only when the
 * server confirms it or the owner dismisses it. Operation ids never change, so sending the same
 * operation again cannot count it twice. A failure stops the queue with everything still in it.
 */
export function createActivityOutbox({
  ownerUid,
  projectId,
  storage, // null for the demo: nothing is stored and no year ever closes
  repositoryFor,
  isOnline = () => true,
  now = () => Date.now(),
}) {
  const persist = Boolean(storage);
  const keyFor = (year) => journalKey(projectId, ownerUid, year);
  let onChange = () => {};
  let session = 0; // a stopped or restarted outbox ignores loops and timers from before
  let active = false;
  let ready = false;
  let running = false;
  let items = [];
  let settled = [];
  let inFlight = null;
  let failure = null; // { item, message }; new taps wait for Retry or Dismiss
  let notice = ''; // a tap that was refused; nothing is waiting because of it
  let savedOnce = false;
  let readyTimer;

  const isClosed = (item) => persist && item !== inFlight && isYearClosed(item.year, now());
  const waiting = () => items.filter((item) => !isClosed(item));
  const publicItem = ({ operation, year, localDate }) => ({ operation, year, localDate });

  function getState() {
    const open = waiting();
    return {
      saveState: failure ? 'error' : open.length ? 'saving' : savedOnce ? 'saved' : 'idle',
      error: failure?.message || notice,
      pendingOperation: open[0]?.operation ?? null,
      /** Everything the server has not confirmed, oldest first. */
      unsaved: open.map(publicItem),
      /** Too late: the server no longer accepts their year. Kept until the owner dismisses them. */
      unsavable: items.filter(isClosed).map(publicItem),
      /** Shown on top of confirmed records. After a failure, unsaved sets are never in a total. */
      shown: [...settled, ...(failure ? [] : open)].map(publicItem),
    };
  }
  const emit = () => {
    if (active) onChange(getState());
  };
  const releaseFailure = () => {
    if (failure && (!failure.item || !waiting().includes(failure.item))) failure = null;
  };
  const drop = (item) => {
    items = items.filter((candidate) => candidate !== item);
    if (persist) clearPending(storage, keyFor(item.year), item.operation.operationId);
  };
  const discard = (item) => {
    drop(item);
    item.resolve(false);
  };
  const fail = (item, error) => {
    const message = friendlyError(error);
    failure = {
      item,
      message: item?.restored ? `An earlier change has not been confirmed. ${message}` : message,
    };
    for (const candidate of items) candidate.resolve(false);
    emit();
  };

  function confirm(operationId, year) {
    const item = items.find((candidate) => candidate.operation.operationId === operationId);
    if (!item) {
      // Confirmed after the app moved on (dismissed, signed out): only the journal is left.
      if (persist) clearPending(storage, keyFor(year), operationId);
      return;
    }
    drop(item);
    savedOnce = true;
    settled = [...settled, item];
    const token = session;
    setTimeout(() => {
      if (session !== token) return;
      settled = settled.filter((candidate) => candidate !== item);
      emit();
    }, SETTLE_LIMIT);
    item.resolve(true);
    item.settle();
    const wasBlocking = failure?.item === item;
    releaseFailure();
    emit();
    // A late confirmation proves the connection works again, so the rest can follow.
    if (wasBlocking) drain();
  }

  /** Resolves true once the item has left the queue, false after a failure. */
  async function send(item, token) {
    const { operation, year } = item;
    let timer;
    try {
      if (persist && !isOnline()) throw Object.assign(new Error('offline'), { code: 'offline' });
      const attempt = Promise.resolve()
        .then(() => repositoryFor(year).execute(operation))
        .catch((error) => {
          // Ids are unique to one tap: if the set already exists, this add was saved earlier.
          if (!(operation.type === 'add' && error?.code === 'conflict')) throw error;
        })
        .then(() => confirm(operation.operationId, year));
      await Promise.race([
        attempt,
        item.settledPromise,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(Object.assign(new Error('unconfirmed'), { code: 'uncertain' })),
            CONFIRMATION_LIMIT
          );
        }),
      ]);
      return true;
    } catch (error) {
      if (session !== token) return false;
      if (!items.includes(item)) return true;
      // Another open tab already confirmed or dismissed this change and cleared it.
      if (
        persist &&
        error?.code === 'conflict' &&
        !hasPending(storage, keyFor(year), operation.operationId)
      ) {
        drop(item);
        item.resolve(true);
        return true;
      }
      inFlight = null;
      if (isClosed(item)) {
        // Its year ended while it was being sent: report it, and carry on with the others.
        item.resolve(false);
        return true;
      }
      fail(item, error);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async function drain() {
    if (!active || running || failure) return;
    running = true;
    const token = session;
    let sent = true;
    while (sent && session === token) {
      const [item] = waiting();
      if (!item) break;
      inFlight = item;
      emit();
      sent = await send(item, token);
    }
    if (session !== token) return;
    inFlight = null;
    running = false;
    emit();
  }

  function enqueue(entry, restored = false) {
    const item = { ...entry, restored };
    const result = new Promise((resolve) => {
      item.resolve = resolve;
    });
    item.settledPromise = new Promise((resolve) => {
      item.settle = resolve;
    });
    items = [...items, item];
    return result;
  }

  return {
    getState,
    start(listener) {
      session += 1;
      active = true;
      ready = false;
      running = false;
      inFlight = null;
      failure = null;
      notice = '';
      savedOnce = false;
      settled = [];
      items = [];
      onChange = listener;
      if (persist)
        readAllPending(storage, projectId, ownerUid).forEach((entry) => enqueue(entry, true));
      if (waiting().length) {
        // Sent as soon as the first records arrive. Until then say so if that is not possible.
        const token = session;
        const giveUp = (code) => {
          if (session === token && !ready && !running && !failure && waiting().length)
            fail(waiting()[0], { code });
        };
        if (!isOnline()) giveUp('offline');
        else readyTimer = setTimeout(() => giveUp('uncertain'), CONFIRMATION_LIMIT);
      }
      emit();
    },
    stop() {
      session += 1;
      active = false;
      clearTimeout(readyTimer);
      for (const item of items) item.resolve(false);
      items = [];
    },
    /** The server answered for the first time: restored operations can go. */
    ready() {
      if (!active || ready) return;
      ready = true;
      clearTimeout(readyTimer);
      if (!running) failure = null;
      drain();
    },
    /** Server-confirmed records for a year; they can prove a change that timed out was saved. */
    observe(year, records) {
      if (!active) return;
      for (const { operation } of items.filter((item) => item.year === year))
        if (records.some((record) => matches(operation, record)))
          confirm(operation.operationId, year);
      const remaining = pruneSettled(settled, year, records);
      if (remaining.length !== settled.length) {
        settled = remaining;
        emit();
      }
    },
    /** Resolves true when confirmed, false if it was refused or could not be confirmed yet. */
    accept(operation, year, localDate) {
      if (!active || failure) return Promise.resolve(false);
      const newest = items.reduce((highest, item) => Math.max(highest, item.order), 0);
      const order = Math.max(now(), newest + 1);
      try {
        if (persist)
          writePending(storage, keyFor(year), ownerUid, year, operation, { order, localDate });
      } catch (error) {
        notice = friendlyError(error);
        emit();
        return Promise.resolve(false);
      }
      notice = '';
      const result = enqueue({ operation, year, order, localDate });
      emit();
      drain();
      return result;
    },
    refuse(error) {
      notice = friendlyError(error);
      emit();
    },
    /** Send everything that is waiting, oldest first. */
    retry() {
      notice = '';
      failure = null;
      emit();
      drain();
    },
    /** Give up on the change that is blocking the queue; everything behind it is kept and sent. */
    discardPending() {
      if (running) return;
      const blocked = failure?.item ?? waiting()[0];
      notice = '';
      failure = null;
      if (blocked) {
        discard(blocked);
        // Changes to a set that was never added have nothing to apply to.
        if (blocked.operation.type === 'add')
          items.filter((item) => item.operation.id === blocked.operation.id).forEach(discard);
      }
      emit();
      drain();
    },
    dismissUnsavable() {
      items.filter(isClosed).forEach(discard);
      emit();
    },
    /** Time passed: a year may have closed, and a closed one must not hold up the rest. */
    tick() {
      const blocked = Boolean(failure);
      releaseFailure();
      emit();
      if (blocked && !failure) drain();
    },
  };
}
