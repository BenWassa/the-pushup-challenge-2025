import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  activityError,
  applyActivityOperation,
  createAddOperation,
  createChangeOperation,
} from '../src/data/activityRepository.js';
import { journalKey, readPending } from '../src/data/activityJournal.js';
import { createActivityOutbox, isYearClosed } from '../src/data/activityOutbox.js';

const OWNER = 'owner';
const PROJECT = 'demo-project';
const NOON = Date.parse('2027-01-10T17:00:00Z');

function createStorage() {
  const values = new Map();
  return {
    values,
    get length() {
      return values.size;
    },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}

/** Fictional server using the app's own state transition. `gate` can delay or reject a request. */
function createServer() {
  const years = new Map();
  const server = {
    received: [],
    gate: async () => {},
    entries: (year) => years.get(year) ?? years.set(year, new Map()).get(year),
    records: (year) => [...server.entries(year).values()].filter((entry) => !entry.deleted),
    amounts: (year) => server.records(year).map((entry) => entry.amount),
    repositoryFor: (year) => ({
      execute: async (operation) => {
        server.received.push(operation.operationId);
        await server.gate(operation);
        const next = applyActivityOperation(server.entries(year).get(operation.id), operation);
        server.entries(year).set(operation.id, next);
        return next;
      },
    }),
  };
  return server;
}

function openApp({ server, storage, clock = { now: NOON }, online = { value: true } }) {
  const outbox = createActivityOutbox({
    ownerUid: OWNER,
    projectId: PROJECT,
    storage,
    repositoryFor: server.repositoryFor,
    isOnline: () => online.value,
    now: () => clock.now,
  });
  outbox.start(() => {});
  return outbox;
}

const newSet = (id, amount, localDate = '2027-01-10', at = NOON) => {
  const year = Number(localDate.slice(0, 4));
  const phase = year === 2027 ? 'TRAINING' : 'OFF_SEASON';
  return createAddOperation(
    { amount, localDate, phase, challengeYear: year, timeZone: 'America/Toronto' },
    OWNER,
    year,
    id,
    at
  );
};
const tap = (outbox, operation) =>
  outbox.accept(operation, operation.record.challengeYear, operation.record.localDate);
const ids = (items) => items.map((item) => item.operation.operationId);
const flush = async () => {
  for (let i = 0; i < 60; i += 1) await Promise.resolve();
};
const never = () => new Promise(() => {});
const offline = () => Promise.reject(activityError('unavailable', 'unavailable'));
const stored = (storage, year = 2027) =>
  ids(readPending(storage, journalKey(PROJECT, OWNER, year), OWNER, year));

test('slow write, several taps, app closed and reopened: every set comes back once, in tap order', async () => {
  const storage = createStorage();
  const server = createServer();
  server.gate = never;
  const first = openApp({ server, storage });
  first.ready();
  // Ids sort in the opposite order to the taps, and every tap is in the same millisecond.
  for (const operation of [newSet('z', 20), newSet('m', 10), newSet('a', 25)]) {
    tap(first, operation);
    assert.ok(stored(storage).includes(operation.operationId), 'journaled during the tap');
  }
  assert.deepEqual(ids(first.getState().shown), ['z', 'm', 'a']);
  await flush();
  assert.deepEqual(server.received, ['z'], 'only the first set had reached the server');
  first.stop();

  server.gate = async () => {};
  server.received = [];
  const second = openApp({ server, storage });
  assert.deepEqual(ids(second.getState().unsaved), ['z', 'm', 'a']);
  assert.deepEqual(server.received, [], 'nothing is sent before the server has answered');
  second.ready();
  await flush();
  assert.deepEqual(server.received, ['z', 'm', 'a']);
  assert.deepEqual(server.amounts(2027), [20, 10, 25]);
  assert.equal(storage.length, 0);
  assert.equal(second.getState().saveState, 'saved');
  second.stop();
});

test('a set saved just before the app closed is not counted again when its journal replays', async () => {
  const storage = createStorage();
  const server = createServer();
  const lost = Promise.withResolvers();
  // The server stores the set and its change, but the app closes before hearing back.
  const add = newSet('a', 20);
  const edit = createChangeOperation('edit', add.record, 30, 'edit-a', NOON);
  server.gate = () => lost.promise;
  const first = openApp({ server, storage });
  first.ready();
  tap(first, add);
  first.accept(edit, 2027, '2027-01-10');
  first.stop();
  for (const operation of [add, edit])
    server.entries(2027).set('a', applyActivityOperation(server.entries(2027).get('a'), operation));

  server.gate = async () => {};
  const second = openApp({ server, storage });
  second.ready();
  await flush();
  assert.deepEqual(server.amounts(2027), [30]);
  assert.equal(second.getState().error, '');
  assert.equal(storage.length, 0);
  second.stop();
});

test('failure in the middle of a queue drops nothing, and one Retry sends the rest in order', async () => {
  const storage = createStorage();
  const server = createServer();
  server.gate = (operation) => (operation.id === 'b' ? offline() : undefined);
  const outbox = openApp({ server, storage });
  outbox.ready();
  const results = [newSet('a', 1), newSet('b', 10), newSet('c', 20), newSet('d', 25)].map(
    (operation) => tap(outbox, operation)
  );
  assert.deepEqual(await Promise.all(results), [true, false, false, false]);
  let state = outbox.getState();
  assert.equal(state.saveState, 'error');
  assert.deepEqual(ids(state.unsaved), ['b', 'c', 'd']);
  assert.deepEqual(stored(storage), ['b', 'c', 'd']);
  assert.ok(!ids(state.shown).some((id) => ['b', 'c', 'd'].includes(id)), 'not claimed as logged');
  assert.equal(await tap(outbox, newSet('e', 1)), false, 'new taps wait for Retry');
  assert.deepEqual(stored(storage), ['b', 'c', 'd']);

  server.gate = async () => {};
  server.received = [];
  outbox.retry();
  await flush();
  assert.deepEqual(server.received, ['b', 'c', 'd']);
  assert.deepEqual(server.amounts(2027), [1, 10, 20, 25]);
  state = outbox.getState();
  assert.equal(state.saveState, 'saved');
  assert.equal(state.error, '');
  assert.equal(storage.length, 0);
  outbox.stop();
});

test('an unsaved add followed by an edit, and by a remove, replays to the right result', async () => {
  const storage = createStorage();
  const server = createServer();
  server.gate = offline;
  const kept = newSet('kept', 20);
  const gone = newSet('gone', 10);
  const edit = createChangeOperation('edit', kept.record, 35, 'edit-kept', NOON);
  const remove = createChangeOperation('remove', gone.record, undefined, 'remove-gone', NOON);
  const first = openApp({ server, storage });
  first.ready();
  tap(first, kept);
  first.accept(edit, 2027, '2027-01-10');
  tap(first, gone);
  first.accept(remove, 2027, '2027-01-10');
  await flush();
  assert.equal(first.getState().unsaved.length, 4);
  first.stop();

  server.gate = async () => {};
  server.received = [];
  const second = openApp({ server, storage });
  second.ready();
  await flush();
  assert.deepEqual(server.received, ['kept', 'edit-kept', 'gone', 'remove-gone']);
  assert.deepEqual(server.amounts(2027), [35]);
  assert.equal(second.getState().error, '');
  assert.equal(storage.length, 0);
  second.stop();
});

test('late confirmation after the 15 second limit: no duplicate, and the waiting sets follow', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const how of ['the original request', 'a Retry', 'a server snapshot']) {
    const storage = createStorage();
    const server = createServer();
    const slow = Promise.withResolvers();
    server.gate = (operation) => (operation.id === 'a' ? slow.promise : undefined);
    const outbox = openApp({ server, storage });
    outbox.ready();
    tap(outbox, newSet('a', 20));
    tap(outbox, newSet('b', 10));
    await flush();
    t.mock.timers.tick(15000);
    await flush();
    assert.match(outbox.getState().error, /taking longer than expected/);
    assert.deepEqual(stored(storage), ['a', 'b'], how);

    if (how === 'a Retry') {
      outbox.retry();
      await flush();
    }
    if (how === 'a server snapshot') outbox.observe(2027, [newSet('a', 20).record]);
    else slow.resolve();
    await flush();
    if (how === 'a server snapshot') {
      slow.resolve();
      await flush();
    }
    assert.deepEqual(server.amounts(2027).sort(), [10, 20], how);
    assert.equal(outbox.getState().saveState, 'saved', how);
    assert.equal(outbox.getState().error, '', how);
    assert.equal(storage.length, 0, how);
    assert.equal(await tap(outbox, newSet('c', 1)), true, 'new taps are not left blocked');
    outbox.stop();
  }
});

test('journal entries written by v1.15.1 and earlier survive the update, before newer sets', async () => {
  const storage = createStorage();
  const server = createServer();
  const key = journalKey(PROJECT, OWNER, 2027);
  const current = newSet('y-current', 20, '2027-01-10', NOON - 2000);
  const edit = createChangeOperation('edit', current.record, 22, 'x-edit', NOON - 1000);
  const oldest = newSet('z-oldest', 5, '2027-01-10', NOON - 3000);
  // v1.15.1: one key per operation, no order. Before that: `operation` under the journal key.
  for (const operation of [edit, current])
    storage.setItem(
      `${key}:${operation.operationId}`,
      JSON.stringify({ ownerUid: OWNER, year: 2027, operations: [operation] })
    );
  storage.setItem(key, JSON.stringify({ ownerUid: OWNER, year: 2027, operation: oldest }));
  storage.setItem(`${key}:broken`, '{');
  const outbox = openApp({ server, storage });
  outbox.ready();
  tap(outbox, newSet('a-new', 1));
  await flush();
  assert.deepEqual(server.received, ['z-oldest', 'y-current', 'x-edit', 'a-new']);
  assert.deepEqual(server.amounts(2027), [5, 22, 1]);
  assert.deepEqual([...storage.values.keys()], [`${key}:broken`]);
  outbox.stop();
});

test('an unsent 31 December set is saved to its own year and date while the server allows it', async () => {
  const storage = createStorage();
  const server = createServer();
  const clock = { now: Date.parse('2027-01-01T04:58:00Z') }; // 23:58 in Toronto
  const online = { value: true };
  const outbox = openApp({ server, storage, clock, online });
  outbox.ready();
  online.value = false;
  tap(outbox, newSet('nye', 20, '2026-12-31', clock.now));
  await flush();
  assert.equal(outbox.getState().saveState, 'error');
  outbox.stop();

  // Reopened at 06:59 Toronto time on New Year's Day, inside the window.
  clock.now = Date.parse('2027-01-01T11:59:00Z');
  online.value = true;
  const reopened = openApp({ server, storage, clock, online });
  assert.deepEqual(reopened.getState().unsavable, []);
  reopened.ready();
  tap(reopened, newSet('new-year', 10, '2027-01-01', clock.now));
  await flush();
  assert.deepEqual(server.amounts(2026), [20]);
  assert.equal(server.records(2026)[0].localDate, '2026-12-31');
  assert.deepEqual(server.amounts(2027), [10]);
  assert.equal(storage.length, 0);
  reopened.stop();
});

test('after the window the 31 December set is named as unsavable and does not block 2027', async () => {
  const storage = createStorage();
  const server = createServer();
  const clock = { now: Date.parse('2027-01-01T11:50:00Z') };
  server.gate = offline;
  const outbox = openApp({ server, storage, clock });
  outbox.ready();
  tap(outbox, newSet('nye', 20, '2026-12-31', Date.parse('2027-01-01T04:58:00Z')));
  tap(outbox, newSet('new-year', 10, '2027-01-01', clock.now));
  await flush();
  assert.equal(outbox.getState().saveState, 'error');

  // The year closes with the app open.
  clock.now = Date.parse('2027-01-01T12:00:00Z');
  server.gate = async () => {};
  server.received = [];
  outbox.tick();
  await flush();
  const expectUnsavable = (state) => {
    assert.deepEqual(
      state.unsavable.map((item) => [item.localDate, item.operation.record.amount]),
      [['2026-12-31', 20]]
    );
    assert.equal(state.saveState === 'error', false);
    assert.equal(state.pendingOperation, null);
  };
  expectUnsavable(outbox.getState());
  assert.deepEqual(server.received, ['new-year'], 'the old set is never sent to any year');
  assert.deepEqual(server.amounts(2026), []);
  outbox.stop();

  // It is still reported after a restart, until the owner dismisses it.
  const reopened = openApp({ server, storage, clock });
  reopened.ready();
  await flush();
  expectUnsavable(reopened.getState());
  assert.equal(await tap(reopened, newSet('later', 1, '2027-01-01', clock.now)), true);
  reopened.dismissUnsavable();
  assert.deepEqual(reopened.getState().unsavable, []);
  assert.equal(storage.length, 0);
  reopened.stop();
});

test('the closing time matches the deployed rules window', async () => {
  const rules = await readFile(new URL('../firestore.rules', import.meta.url), 'utf8');
  assert.match(rules, /timestamp\.date\(int\(year\) \+ 1, 1, 1\) \+ duration\.value\(12, 'h'\)/);
  assert.equal(isYearClosed(2026, Date.parse('2027-01-01T11:59:59.999Z')), false);
  assert.equal(isYearClosed(2026, Date.parse('2027-01-01T12:00:00Z')), true);
});

test('a set that cannot be journaled is not shown or sent, and the next tap still works', async () => {
  const server = createServer();
  const storage = createStorage();
  const write = storage.setItem;
  for (const broken of [
    () => {
      throw new Error('quota');
    },
    () => {}, // some private modes ignore writes silently
  ]) {
    storage.setItem = broken;
    const outbox = openApp({ server, storage });
    outbox.ready();
    assert.equal(await tap(outbox, newSet('a', 20)), false);
    assert.match(outbox.getState().error, /^Not logged/);
    assert.deepEqual(outbox.getState().shown, []);
    assert.equal(outbox.getState().pendingOperation, null);
    assert.deepEqual(server.received, []);
    storage.setItem = write;
    assert.equal(await tap(outbox, newSet(`b${server.received.length}`, 10)), true);
    assert.equal(outbox.getState().error, '');
    outbox.stop();
    server.received = [];
    server.entries(2027).clear();
  }
});

test('dismissing gives up on the blocked change only and sends the ones behind it', async () => {
  const storage = createStorage();
  const server = createServer();
  const changedElsewhere = { ...newSet('old', 20).record, amount: 40, revision: 2 };
  server.entries(2027).set('old', { ...changedElsewhere, lastOperationId: 'other-device' });
  const outbox = openApp({ server, storage });
  outbox.ready();
  outbox.accept(
    createChangeOperation('edit', newSet('old', 20).record, 25, 'stale', NOON),
    2027,
    '2027-01-10'
  );
  tap(outbox, newSet('b', 10));
  await flush();
  assert.match(outbox.getState().error, /changed on another device/);
  assert.deepEqual(ids(outbox.getState().unsaved), ['stale', 'b']);
  outbox.discardPending();
  await flush();
  assert.deepEqual(server.amounts(2027), [40, 10]);
  assert.equal(storage.length, 0);
  assert.equal(outbox.getState().saveState, 'saved');
  outbox.stop();
});

test('opened offline: waiting sets are reported at once and sent when the server answers', async () => {
  const storage = createStorage();
  const server = createServer();
  server.gate = never;
  const first = openApp({ server, storage });
  first.ready();
  tap(first, newSet('a', 20));
  first.stop();
  server.gate = async () => {};
  const online = { value: false };
  const second = openApp({ server, storage, online });
  assert.match(second.getState().error, /^An earlier change has not been confirmed/);
  assert.deepEqual(ids(second.getState().unsaved), ['a']);
  assert.deepEqual(second.getState().shown, []);
  online.value = true;
  second.ready();
  await flush();
  assert.deepEqual(server.amounts(2027), [20]);
  assert.equal(second.getState().error, '');
  second.stop();
});

test('two open tabs sharing a journal do not double count or report a false conflict', async () => {
  const storage = createStorage();
  const server = createServer();
  const held = Promise.withResolvers();
  server.gate = () => held.promise;
  const one = openApp({ server, storage });
  one.ready();
  const add = newSet('a', 20);
  tap(one, add);
  one.accept(createChangeOperation('edit', add.record, 30, 'edit-a', NOON), 2027, '2027-01-10');
  const two = openApp({ server, storage });
  two.ready();
  held.resolve();
  await flush();
  assert.deepEqual(server.amounts(2027), [30]);
  for (const tab of [one, two]) {
    assert.equal(tab.getState().error, '');
    assert.deepEqual(tab.getState().unsaved, []);
    tab.stop();
  }
  assert.equal(storage.length, 0);
});

test('signing out keeps waiting sets for that account and never sends them as another', async () => {
  const storage = createStorage();
  const server = createServer();
  server.gate = never;
  const owner = openApp({ server, storage });
  owner.ready();
  tap(owner, newSet('a', 20));
  owner.stop();
  const other = createActivityOutbox({
    ownerUid: 'other',
    projectId: PROJECT,
    storage,
    repositoryFor: server.repositoryFor,
    now: () => NOON,
  });
  other.start(() => {});
  assert.deepEqual(other.getState().unsaved, []);
  assert.deepEqual(stored(storage), ['a']);
  other.stop();
});
