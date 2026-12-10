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

export const FLOOD_WARN_THRESHOLD = 20;
export const FLOOD_WINDOW_MS = 60 * 60 * 1000;

/** Dedupes the repeat-flood warning per session+text so it fires once per window. */
export class PromptFloodGuard {
  private readonly expiresAt = new Map<string, number>();

  shouldWarn(contentSessionId: string, storedText: string, count: number, nowEpoch: number): boolean {
    for (const [key, expiry] of this.expiresAt) {
      if (expiry <= nowEpoch) this.expiresAt.delete(key);
    }
    if (count < FLOOD_WARN_THRESHOLD) return false;
    const key = `${contentSessionId}\u0000${storedText}`;
    if (this.expiresAt.has(key)) return false;
    this.expiresAt.set(key, nowEpoch + FLOOD_WINDOW_MS);
    return true;
  }

  reset(): void {
    this.expiresAt.clear();
  }
}

export const promptFloodGuard = new PromptFloodGuard();
