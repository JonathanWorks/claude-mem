import { afterEach, describe, expect, it } from 'bun:test';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';

const stores: SessionStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function newStore() {
  const store = new SessionStore(':memory:');
  stores.push(store);
  return store;
}

function addSession(store: SessionStore, contentId: string, memoryId: string | null, project = 'shared-project'): number {
  const id = store.createSDKSession(contentId, project, 'request');
  if (memoryId) store.ensureMemorySessionIdRegistered(id, memoryId);
  return id;
}

function addNote(store: SessionStore, memoryId: string, title: string | null, subtitle: string | null = null): void {
  store.db.prepare(`
    INSERT INTO observations (memory_session_id, project, text, type, title, subtitle, created_at, created_at_epoch)
    VALUES (?, 'shared-project', '', 'discovery', ?, ?, '2026-01-01T00:00:00Z', 1)
  `).run(memoryId, title, subtitle);
}

describe('SessionStore.getRecentObservationNotes', () => {
  it('returns only the asked session\'s notes when two sessions share a project', () => {
    const store = newStore();
    const a = addSession(store, 'content-a', 'memory-a');
    const b = addSession(store, 'content-b', 'memory-b');
    addNote(store, 'memory-a', 'a-1');
    addNote(store, 'memory-b', 'b-1');
    addNote(store, 'memory-a', 'a-2', 'a sub');
    expect(store.getRecentObservationNotes(a, 10)).toEqual([
      { title: 'a-1', subtitle: null }, { title: 'a-2', subtitle: 'a sub' },
    ]);
    expect(store.getRecentObservationNotes(b, 10)).toEqual([{ title: 'b-1', subtitle: null }]);
  });

  it('skips null, empty and whitespace-only titles', () => {
    const store = newStore();
    const id = addSession(store, 'content-a', 'memory-a');
    for (const title of ['kept', null, '', '   ']) addNote(store, 'memory-a', title);
    expect(store.getRecentObservationNotes(id, 10).map(note => note.title)).toEqual(['kept']);
  });

  it('returns the newest `limit` notes in chronological order', () => {
    const store = newStore();
    const id = addSession(store, 'content-a', 'memory-a');
    for (let i = 0; i < 5; i++) addNote(store, 'memory-a', `n-${i}`);
    expect(store.getRecentObservationNotes(id, 3).map(note => note.title)).toEqual(['n-2', 'n-3', 'n-4']);
    expect(store.getRecentObservationNotes(id, 5)).toHaveLength(5);
    expect(store.getRecentObservationNotes(id, 0)).toEqual([]);
    expect(store.getRecentObservationNotes(id, -1)).toEqual([]);
  });

  it('returns nothing for an unknown session or one with no memory session id', () => {
    const store = newStore();
    const unregistered = addSession(store, 'content-a', null);
    expect(store.getRecentObservationNotes(unregistered, 10)).toEqual([]);
    expect(store.getRecentObservationNotes(9999, 10)).toEqual([]);
  });

  it('never lists another session\'s note, even one sharing a content session id on another platform', () => {
    const store = newStore();
    const a = addSession(store, 'content-shared', 'memory-a');
    const other = store.createSDKSession('content-shared', 'shared-project', 'request', undefined, 'codex');
    store.ensureMemorySessionIdRegistered(other, 'memory-other');
    addNote(store, 'memory-a', 'a-1');
    addNote(store, 'memory-other', 'other-1');
    expect(store.getRecentObservationNotes(a, 10).map(note => note.title)).toEqual(['a-1']);
    expect(store.getRecentObservationNotes(other, 10).map(note => note.title)).toEqual(['other-1']);
  });

  it('orders by id, not by created_at_epoch', () => {
    const store = newStore();
    const id = addSession(store, 'content-a', 'memory-a');
    for (const [title, epoch] of [['first', 900], ['second', 100], ['third', 500]] as const) {
      store.db.prepare(`
        INSERT INTO observations (memory_session_id, project, text, type, title, created_at, created_at_epoch)
        VALUES ('memory-a', 'shared-project', '', 'discovery', ?, '2026-01-01T00:00:00Z', ?)
      `).run(title, epoch);
    }
    expect(store.getRecentObservationNotes(id, 10).map(note => note.title)).toEqual(['first', 'second', 'third']);
    expect(store.getRecentObservationNotes(id, 2).map(note => note.title)).toEqual(['second', 'third']);
  });
});
