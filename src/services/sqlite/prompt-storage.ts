import { createHash } from 'crypto';
import { stripMemoryTags } from '../../utils/tag-stripping.js';
import { logger } from '../../utils/logger.js';

export const MAX_STORED_PROMPT_CHARS = 4000;

// Stand-in written when a session is initialized with no usable prompt text; later real prompts may replace this durable value.
export const MEDIA_PROMPT_PLACEHOLDER = '[media prompt]';

export function normalizeStoredPromptText(promptText: string): string {
  // Never fall back to the raw text: a prompt that is entirely <private> (or
  // other memory tags) must not be stored, unstripped and unredacted.
  const preferredPrompt = stripMemoryTags(promptText).trim();

  if (preferredPrompt.length <= MAX_STORED_PROMPT_CHARS) {
    return preferredPrompt;
  }

  // Keep stored prompt history bounded; search/timeline views need the user ask, not the full wrapper blob.
  logger.debug('DB', 'Truncated stored prompt text to the configured cap', {
    originalLength: preferredPrompt.length,
    storedLength: MAX_STORED_PROMPT_CHARS,
  });
  return `${preferredPrompt.slice(0, MAX_STORED_PROMPT_CHARS - 1)}…`;
}

/**
 * Identity of a prompt's whole text: SHA-256 of the cleaned, untruncated ask. The stored text
 * is clamped (and a media prompt is a placeholder), so two different prompts can store as the
 * same text; this hash tells them apart.
 */
export function promptIdentityHash(promptText: string): string {
  return createHash('sha256').update(stripMemoryTags(promptText).trim()).digest('hex');
}

/**
 * A one-row SQL source holding a prompt that is not stored yet; bind (identity hash, stored text)
 * in that order. It has no row id: it always carries a hash, so `promptKeySql` never reads it.
 */
export const INCOMING_PROMPT_ROW_SQL = '(SELECT ? AS native_prompt_hash, ? AS prompt_text, NULL AS id)';

/**
 * The one rule for "which prompt is this user_prompts row", as a SQL expression over a row alias
 * (exposing `id`, `native_prompt_hash` and `prompt_text`). Two rows are the same prompt exactly
 * when their keys are equal. Nothing else decides identity: the capture guards, the viewer's
 * paginated list and the one-time repeat cleanup all read this expression, and the cleanup treats
 * the key as an opaque string.
 * - a row that kept the hash of its whole text: `h:` + hash. The stored text is clamped, so equal
 *   stored text says nothing and different hashes are never the same prompt;
 * - no hash and a clamped stored text: `r:` + row id, never the same as any other row, because a
 *   clamped text says nothing about the rest of the prompt;
 * - no hash and an unclamped text: `t:` + the stored text.
 * A stored text counts as clamped from MAX_STORED_PROMPT_CHARS characters, or, because the clamp
 * counts UTF-16 units while SQLite counts code points, from half that when it ends in the clamp's
 * ellipsis. That errs toward "different", never toward hiding a prompt. (SQLite `length()` and
 * `substr()` stop at an embedded NUL; the test is SQL's own, so it is the same everywhere.)
 *
 * Meaning: a hashed row never matches a row saved without a hash, even when the text is equal.
 */
export function promptKeySql(alias: string): string {
  const clamped = `(length(${alias}.prompt_text) >= ${MAX_STORED_PROMPT_CHARS}
        OR (length(${alias}.prompt_text) >= ${MAX_STORED_PROMPT_CHARS / 2} AND substr(${alias}.prompt_text, -1) = '…'))`;
  return `(CASE
      WHEN ${alias}.native_prompt_hash IS NOT NULL THEN 'h:' || ${alias}.native_prompt_hash
      WHEN ${clamped} THEN 'r:' || ${alias}.id
      ELSE 't:' || ${alias}.prompt_text
    END)`;
}

/** "These two rows are the same prompt": their `promptKeySql` keys are equal. A prompt not stored yet is `INCOMING_PROMPT_ROW_SQL`. */
export function samePromptSql(a: string, b: string): string {
  return `(${promptKeySql(a)} = ${promptKeySql(b)})`;
}
