import { validateActivity, activityError } from './activityRepository.js';

// One storage key per operation: `{journalKey}:{operationId}` holding
// `{ ownerUid, year, order, localDate, operations: [operation] }`.
// Older entries are still read: v1.15.1 wrote the same key without `order` and `localDate`, and
// earlier builds kept `{ operation }` or `{ operations }` directly under the journal key.
const ownerKey = (projectId, ownerUid) =>
  `pushup:v2:pending:${encodeURIComponent(projectId)}:${encodeURIComponent(ownerUid)}:`;
export function journalKey(projectId, ownerUid, year) {
  return `${ownerKey(projectId, ownerUid)}${year}`;
}
const parseJournal = (value) => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};
const operationsIn = (value) => value?.operations || (value?.operation ? [value.operation] : []);
const storedKeys = (storage, prefix) => {
  const keys = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys.sort();
};
const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function isValidOperation(operation, ownerUid, year) {
  if (!operation || !validId(operation.id) || !validId(operation.operationId)) return false;
  if (operation.type === 'add') {
    try {
      validateActivity(operation.record, ownerUid, year);
    } catch {
      return false;
    }
    return operation.record.id === operation.id && operation.operationId === operation.id;
  }
  return (
    ['edit', 'remove'].includes(operation.type) &&
    Number.isInteger(operation.expectedRevision) &&
    operation.expectedRevision >= 1 &&
    Number.isInteger(operation.amount) &&
    operation.amount >= 1 &&
    operation.amount <= 10000 &&
    Number.isSafeInteger(operation.updatedAt)
  );
}

// `order` is on the epoch-millisecond scale, so entries written before it existed sort by the
// moment they were made. An add always precedes changes to it, even within one millisecond.
const tapTime = (operation) =>
  operation.type === 'add' ? operation.record.createdAt : operation.updatedAt;
const revisionStep = (operation) => (operation.type === 'add' ? 0 : operation.expectedRevision);
const byTapOrder = (a, b) =>
  a.order - b.order || revisionStep(a.operation) - revisionStep(b.operation);

/** Every valid pending operation for one owner and year, in the order they were tapped. */
export function readPending(storage, key, ownerUid, year) {
  try {
    const entries = new Map();
    for (const storedKey of [...storedKeys(storage, `${key}:`), key]) {
      const value = parseJournal(storage.getItem(storedKey));
      if (value?.ownerUid !== ownerUid || value?.year !== year) continue;
      for (const operation of operationsIn(value)) {
        if (!isValidOperation(operation, ownerUid, year) || entries.has(operation.operationId))
          continue;
        entries.set(operation.operationId, {
          operation,
          year,
          order: Number.isSafeInteger(value.order) ? value.order : tapTime(operation),
          localDate: operation.record?.localDate ?? value.localDate ?? null,
        });
      }
    }
    return [...entries.values()].sort(byTapOrder);
  } catch {
    return [];
  }
}

/** Pending operations for every year this owner has any, so a year change cannot hide one. */
export function readAllPending(storage, projectId, ownerUid) {
  try {
    const prefix = ownerKey(projectId, ownerUid);
    const years = new Set(
      storedKeys(storage, prefix)
        .map((key) => /^(\d{4})(?::|$)/.exec(key.slice(prefix.length)))
        .filter(Boolean)
        .map((match) => Number(match[1]))
    );
    return [...years]
      .flatMap((year) => readPending(storage, `${prefix}${year}`, ownerUid, year))
      .sort(byTapOrder);
  } catch {
    return [];
  }
}

/** Store one operation. Throws unless it is really there, so a set is never shown without it. */
export function writePending(storage, key, ownerUid, year, operation, { order, localDate } = {}) {
  try {
    // Each operation has its own atomic key: concurrent tabs cannot overwrite a journal slot.
    const storedKey = `${key}:${operation.operationId}`;
    const value = JSON.stringify({ ownerUid, year, order, localDate, operations: [operation] });
    storage.setItem(storedKey, value);
    if (storage.getItem(storedKey) !== value) throw new Error('not stored');
  } catch {
    throw activityError(
      'invalid-journal',
      'Not logged: this browser could not keep the set safe while saving. Allow site storage or free some space, then log it again.'
    );
  }
}

export function hasPending(storage, key, operationId) {
  try {
    return (
      storage.getItem(`${key}:${operationId}`) !== null ||
      operationsIn(parseJournal(storage.getItem(key))).some(
        (operation) => operation?.operationId === operationId
      )
    );
  } catch {
    return true;
  }
}

export function clearPending(storage, key, operationId) {
  try {
    if (!operationId) {
      storedKeys(storage, `${key}:`).forEach((storedKey) => storage.removeItem(storedKey));
      storage.removeItem(key);
      return;
    }
    storage.removeItem(`${key}:${operationId}`);
    const previous = parseJournal(storage.getItem(key));
    const operations = operationsIn(previous).filter(
      (operation) => operation?.operationId !== operationId
    );
    if (operations.length)
      storage.setItem(key, JSON.stringify({ ...previous, operation: undefined, operations }));
    else storage.removeItem(key);
  } catch {
    /* A stale journal can safely retry the same operation. */
  }
}
