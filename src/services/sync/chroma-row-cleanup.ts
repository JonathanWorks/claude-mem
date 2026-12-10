import type { Database } from 'bun:sqlite';
import { logger } from '../../utils/logger.js';

// Durable Chroma cleanup for deleted rows. A deleted row's vectors are keyed by its local
// sqlite id, and Chroma backfill only walks SQLite rows, so nothing but this queue would ever
// remove them. The id is queued in the SAME transaction as the row delete (the origin's
// cleanup and a replica applying a tombstone both do this), then drained after commit: a
// Chroma outage or a crash leaves the id queued for the next pass instead of orphaning the
// documents for good.

const CHROMA_DRAIN_FAILURE_LIMIT = 5;

export interface ChromaRowDeleter {
  deleteRowDocuments(docType: string, sqliteId: number): Promise<unknown>;
}

/** Queue one deleted row's Chroma documents for cleanup. Call inside the delete's transaction. */
export function queueChromaRowCleanup(db: Database, docType: string, sqliteId: number): void {
  db.prepare('INSERT OR IGNORE INTO chroma_row_cleanup_pending (doc_type, sqlite_id) VALUES (?, ?)')
    .run(docType, sqliteId);
}

export function hasPendingChromaCleanup(db: Database): boolean {
  return db.query('SELECT 1 FROM chroma_row_cleanup_pending LIMIT 1').get() != null;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, 0);
    timer.unref?.();
  });
}

/**
 * Remove the Chroma documents of deleted rows, one row at a time, clearing each pending id
 * only after Chroma confirmed it. Chroma being down leaves the ids in place for the next
 * pass; the pass gives up after a few consecutive failures instead of hammering it.
 * Returns the number of rows cleaned.
 */
export async function drainChromaRowCleanup(
  db: Database,
  chroma: ChromaRowDeleter,
  options: { shouldStop?: () => boolean } = {}
): Promise<number> {
  const pending = db.query(
    'SELECT doc_type, sqlite_id FROM chroma_row_cleanup_pending ORDER BY sqlite_id'
  ).all() as Array<{ doc_type: string; sqlite_id: number }>;
  const clear = db.query('DELETE FROM chroma_row_cleanup_pending WHERE doc_type = ? AND sqlite_id = ?');
  let cleaned = 0;
  let consecutiveFailures = 0;
  for (const row of pending) {
    if (options.shouldStop?.()) break;
    try {
      await chroma.deleteRowDocuments(row.doc_type, row.sqlite_id);
      clear.run(row.doc_type, row.sqlite_id);
      cleaned += 1;
      consecutiveFailures = 0;
    } catch (error) {
      consecutiveFailures += 1;
      logger.warn('CHROMA_SYNC', 'Chroma cleanup of a deleted row failed; it stays queued', { docType: row.doc_type, sqliteId: row.sqlite_id }, error instanceof Error ? error : new Error(String(error)));
      if (consecutiveFailures >= CHROMA_DRAIN_FAILURE_LIMIT) break;
    }
    await yieldToEventLoop();
  }
  return cleaned;
}
