import type { Database } from 'bun:sqlite';
import { logger } from '../../utils/logger.js';
import type { ContentKind } from './CanonicalContent.js';
import type { CloudSync } from './CloudSync.js';

/** Content kinds whose rows can be deleted and whose Chroma documents then need cleaning. */
export type DeletableKind = Exclude<ContentKind, 'work_state'>;

export type DeletableTable = 'observations' | 'session_summaries' | 'user_prompts';

// Chroma doc_type per content kind. Observation and summary id spaces overlap,
// so row cleanup must be scoped by doc_type, not sqlite_id alone.
export const CHROMA_DOC_TYPES: Record<DeletableKind, string> = {
  observation: 'observation',
  summary: 'session_summary',
  prompt: 'user_prompt',
};

export type RowDeletableCheck = { ok: true } | { ok: false; status: number; error: string };

/**
 * Pure safety check: can this row be deleted right now without stranding a
 * replica? No mutation. The delete routes and the repeated-prompt cleanup share
 * it, so both refuse the same unreplicated deletes.
 */
export function checkContentRowDeletable(
  db: Database,
  cloudSync: CloudSync | null,
  kind: ContentKind,
  originLocalId: string,
): RowDeletableCheck {
  if (cloudSync?.isConfigured()) {
    if (!cloudSync.localDeviceId()) {
      logger.debug('CLOUD_SYNC', 'Refusing a delete: cloud sync has no device id', { kind, originLocalId });
      return { ok: false, status: 503, error: 'cloud sync identity unavailable; refusing an unreplicated delete' };
    }
    return { ok: true };
  }
  // A row with an acknowledged entity head must never be silently deleted
  // while its sync identity is unavailable: that would strand replicas.
  const acknowledged = db.prepare(`
    SELECT 1 AS found FROM sync_entity_heads
    WHERE kind = ? AND origin_local_id = ? LIMIT 1
  `).get(kind, originLocalId) as { found: number } | undefined;
  if (acknowledged) {
    logger.debug('CLOUD_SYNC', 'Refusing a delete: replicas hold this row and cloud sync is unavailable', { kind, originLocalId });
    return { ok: false, status: 503, error: 'cloud sync unavailable; refusing an unreplicated delete' };
  }
  return { ok: true };
}

/**
 * Mutation only: the caller must have called checkContentRowDeletable for this
 * row. With sync configured the delete is a durable tombstone (queueDelete);
 * without it the row is deleted directly.
 */
export function commitContentRowDelete(
  db: Database,
  cloudSync: CloudSync | null,
  kind: ContentKind,
  table: DeletableTable,
  originLocalId: string,
): string | null {
  if (cloudSync?.isConfigured()) {
    return cloudSync.queueDelete(kind, originLocalId);
  }
  db.prepare(
    `DELETE FROM ${table} WHERE id = ? AND origin_device_id IS NULL`
  ).run(originLocalId);
  return null;
}
