
import type { Database } from 'bun:sqlite';
import { logger } from '../../../utils/logger.js';
import type { LatestPromptResult } from '../../../types/database.js';
import { DEFAULT_PLATFORM_SOURCE } from '../../../shared/platform-source.js';
import { INCOMING_PROMPT_ROW_SQL, samePromptSql } from '../prompt-storage.js';

/**
 * The prompt a retry of `promptText` would duplicate: same session, inside the window, same whole
 * text. `identityHash` is the hash of the prompt as received (before any clamp); the stored row is
 * compared to it by `samePromptSql`, the one prompt identity rule.
 */
export function findRecentDuplicateUserPrompt(
  db: Database,
  contentSessionId: string,
  promptText: string,
  windowMs: number,
  sessionDbId: number | undefined,
  identityHash: string
): LatestPromptResult | undefined {
  const cutoffEpoch = Date.now() - windowMs;
  const whereClause = sessionDbId !== undefined ? 'up.session_db_id = ?' : 'up.content_session_id = ?';
  const sessionParam = sessionDbId ?? contentSessionId;
  const stmt = db.prepare(`
    SELECT
      up.*,
      s.memory_session_id,
      s.project,
      COALESCE(s.platform_source, '${DEFAULT_PLATFORM_SOURCE}') as platform_source
    FROM user_prompts up
    JOIN sdk_sessions s ON up.session_db_id = s.id
    CROSS JOIN ${INCOMING_PROMPT_ROW_SQL} incoming
    WHERE ${whereClause}
      AND ${samePromptSql('up', 'incoming')}
      AND up.created_at_epoch >= ?
    ORDER BY up.created_at_epoch DESC
    LIMIT 1
  `);

  return (stmt.get(identityHash, promptText, sessionParam, cutoffEpoch) as LatestPromptResult | null) ?? undefined;
}
