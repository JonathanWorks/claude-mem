import { Database } from 'bun:sqlite';
import { logger } from '../../../utils/logger.js';
import { MEDIA_PROMPT_PLACEHOLDER } from '../prompt-storage.js';

// On-demand repeat cleanup. Two stored prompts are repeats only when ALL hold:
//   1. same content_session_id;
//   2. byte-identical stored prompt_text (compared as BLOB);
//   3. neither is the media placeholder or empty;
//   4. neither was cut at the old storage clamp (3990+ long and ending in the ellipsis);
//   5. both have origin_device_id IS NULL.
// Per group the earliest row (created_at_epoch, then id) is kept, and so is the session's
// highest prompt_number row. Stored hashes are never consulted.

const CLAMP_MIN_LENGTH = 3990;
const SCAN_PAGE_ROWS = 50;
const SESSION_PAGE = 200;

/**
 * Rule 4 in bytes: byte length is never below character length, and the ellipsis is the
 * three bytes E2 80 A6, so this excludes a superset of the character rule. BLOB casts also
 * keep NUL bytes from ending the text early.
 */
export function eligibleRowSql(alias: string): string {
  const placeholder = MEDIA_PROMPT_PLACEHOLDER.replace(/'/g, "''");
  return `(${alias}.origin_device_id IS NULL
    AND trim(${alias}.prompt_text) <> ''
    AND ${alias}.prompt_text <> '${placeholder}'
    AND NOT (length(CAST(${alias}.prompt_text AS BLOB)) >= ${CLAMP_MIN_LENGTH}
             AND substr(CAST(${alias}.prompt_text AS BLOB), -3) = X'E280A6'))`;
}

/**
 * A session's newest prompt is never deleted, matched by content session and by session row
 * (prompt numbering resolves through session_db_id when it can). Ties are all kept.
 */
export function notNewestPromptSql(alias: string): string {
  return `(${alias}.prompt_number < (SELECT MAX(m.prompt_number) FROM user_prompts m
              WHERE m.content_session_id = ${alias}.content_session_id)
    AND (${alias}.session_db_id IS NULL OR ${alias}.prompt_number < (SELECT MAX(m.prompt_number)
              FROM user_prompts m WHERE m.session_db_id = ${alias}.session_db_id)))`;
}

export interface RepeatCandidate {
  id: number;
  keeperId: number;
  contentSessionId: string;
}

interface ScanRow {
  id: number;
  created_at_epoch: number;
  prompt_number: number;
  session_db_id: number | null;
  size: number;
  bytes: Uint8Array;
}

interface Keeper {
  id: number;
  epoch: number;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

function isEarlier(a: Keeper, b: Keeper): boolean {
  return a.epoch < b.epoch || (a.epoch === b.epoch && a.id < b.id);
}

/**
 * Candidates of one session. Rows are read a page at a time (legacy prompts from before the
 * clamp can be megabytes) and grouped by a hash of their bytes. A hash collision can only
 * produce a wrong candidate, which recheckRepeat rejects by comparing the bytes in SQL.
 */
async function scanSession(db: Database, contentSessionId: string): Promise<{ groups: number; candidates: RepeatCandidate[] }> {
  const page = db.prepare(`
    SELECT up.id, up.created_at_epoch, up.prompt_number, up.session_db_id,
           length(CAST(up.prompt_text AS BLOB)) AS size, CAST(up.prompt_text AS BLOB) AS bytes
    FROM user_prompts up
    WHERE up.content_session_id = ? AND up.id > ? AND ${eligibleRowSql('up')}
    ORDER BY up.id LIMIT ${SCAN_PAGE_ROWS}
  `);
  const keepers = new Map<string, Keeper>();
  const members = new Map<string, ScanRow[]>();
  let lastId = 0;
  for (;;) {
    const rows = page.all(contentSessionId, lastId) as ScanRow[];
    if (rows.length === 0) break;
    for (const row of rows) {
      const key = `${row.size}:${Bun.hash(row.bytes)}`;
      const keeper = keepers.get(key);
      const here = { id: row.id, epoch: row.created_at_epoch };
      if (!keeper || isEarlier(here, keeper)) keepers.set(key, here);
      const group = members.get(key) ?? [];
      group.push({ ...row, bytes: new Uint8Array(0) });
      members.set(key, group);
    }
    lastId = rows[rows.length - 1].id;
    await yieldToEventLoop();
  }

  const maxByContent = (db.prepare('SELECT MAX(prompt_number) AS n FROM user_prompts WHERE content_session_id = ?')
    .get(contentSessionId) as { n: number | null }).n ?? 0;
  const maxBySessionRow = new Map<number, number>();
  const maxForSessionRow = (sessionDbId: number): number => {
    if (!maxBySessionRow.has(sessionDbId)) {
      const row = db.prepare('SELECT MAX(prompt_number) AS n FROM user_prompts WHERE session_db_id = ?')
        .get(sessionDbId) as { n: number | null };
      maxBySessionRow.set(sessionDbId, row.n ?? 0);
    }
    return maxBySessionRow.get(sessionDbId)!;
  };

  let groups = 0;
  const candidates: RepeatCandidate[] = [];
  for (const [key, group] of members) {
    if (group.length < 2) continue;
    groups++;
    const keeper = keepers.get(key)!;
    for (const row of group) {
      if (row.id === keeper.id) continue;
      if (row.prompt_number >= maxByContent) continue;
      if (row.session_db_id !== null && row.prompt_number >= maxForSessionRow(row.session_db_id)) continue;
      candidates.push({ id: row.id, keeperId: keeper.id, contentSessionId });
    }
  }
  return { groups, candidates };
}

/** Scan every session with at least two eligible rows. Reads only; never holds a transaction. */
export async function findRepeatCandidates(db: Database): Promise<{ groups: number; candidates: RepeatCandidate[] }> {
  const sessions = db.prepare(`
    SELECT content_session_id FROM user_prompts
    WHERE content_session_id > ? GROUP BY content_session_id HAVING COUNT(*) > 1
    ORDER BY content_session_id LIMIT ${SESSION_PAGE}
  `);
  let groups = 0;
  let sessionsScanned = 0;
  const candidates: RepeatCandidate[] = [];
  let after = '';
  for (;;) {
    const rows = sessions.all(after) as Array<{ content_session_id: string }>;
    if (rows.length === 0) break;
    for (const row of rows) {
      sessionsScanned++;
      const found = await scanSession(db, row.content_session_id);
      groups += found.groups;
      candidates.push(...found.candidates);
    }
    after = rows[rows.length - 1].content_session_id;
    await yieldToEventLoop();
  }
  logger.debug('DB', 'Repeat cleanup scan finished', { sessionsScanned, groups, candidates: candidates.length });
  return { groups, candidates };
}

/**
 * Just before a delete, inside the same transaction: the doomed row and its keeper still
 * exist, are in one session, are byte-identical, the keeper is earlier, both are still
 * eligible, and the doomed row is not the session's newest prompt.
 */
export function recheckRepeat(db: Database, candidate: RepeatCandidate): boolean {
  const row = db.prepare(`
    SELECT 1 AS ok FROM user_prompts d JOIN user_prompts k ON k.id = ?
    WHERE d.id = ? AND d.content_session_id = ? AND k.content_session_id = d.content_session_id
      AND CAST(d.prompt_text AS BLOB) = CAST(k.prompt_text AS BLOB)
      AND (k.created_at_epoch < d.created_at_epoch OR (k.created_at_epoch = d.created_at_epoch AND k.id < d.id))
      AND ${eligibleRowSql('d')} AND ${eligibleRowSql('k')} AND ${notNewestPromptSql('d')}
  `).get(candidate.keeperId, candidate.id, candidate.contentSessionId);
  return row != null;
}
