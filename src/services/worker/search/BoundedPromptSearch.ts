import { ContextReadWorkerClient } from '../../context/ContextReadWorkerClient.js';
import type { SearchOptions, UserPromptSearchResult } from '../../sqlite/types.js';
import { logger } from '../../../utils/logger.js';

/**
 * How long a search response waits on the prompt substring scan. Well under the 30 s client timeout;
 * a rare term scans every prompt row (tens of seconds on a large database).
 */
export const PROMPT_SEARCH_DEADLINE_MS = 5_000;

export type PromptSearchReader = Pick<ContextReadWorkerClient, 'searchUserPrompts'> & { close?(): Promise<void> };

export interface BoundedPromptResult {
  prompts: UserPromptSearchResult[];
  incomplete: boolean;
  reason?: 'deadline' | 'busy' | 'error';
}

/**
 * Runs the prompt LIKE scan on a reader thread of its own and waits for it only up to a deadline.
 * One scan at a time: the reader thread is serial, so a queued scan would wait behind a scan that
 * may run for tens of seconds and miss its deadline anyway. A scan that cannot be waited for is
 * reported as incomplete, never as "no matches". The thread is never terminated (bun 1.3.8 kills
 * the whole process on terminate); the deadline means "stop waiting", and the scan finishes alone.
 */
export class BoundedPromptSearch {
  private scanInFlight = false;

  constructor(
    private readonly reader: PromptSearchReader = new ContextReadWorkerClient(),
    private readonly deadlineMs: number = PROMPT_SEARCH_DEADLINE_MS
  ) {}

  get inFlight(): boolean { return this.scanInFlight; }

  async search(query: string, options: SearchOptions): Promise<BoundedPromptResult> {
    if (this.scanInFlight) {
      return { prompts: [], incomplete: true, reason: 'busy' };
    }
    this.scanInFlight = true;

    let scan: Promise<UserPromptSearchResult[]>;
    try {
      scan = this.reader.searchUserPrompts(query, options);
    } catch (error) {
      this.scanInFlight = false;
      return this.failed(error);
    }
    // The flag clears only when the scan itself settles, so a late result is dropped and the next search is allowed.
    const settled = scan.finally(() => { this.scanInFlight = false; });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'deadline'>(resolve => {
      timer = setTimeout(() => resolve('deadline'), this.deadlineMs);
      timer.unref?.();
    });

    try {
      const outcome = await Promise.race([settled, deadline]);
      if (outcome === 'deadline') {
        // A late rejection must not become an unhandled rejection.
        settled.catch(() => undefined);
        logger.warn('SEARCH', 'Prompt search passed its deadline; returning without prompt matches', { deadlineMs: this.deadlineMs });
        return { prompts: [], incomplete: true, reason: 'deadline' };
      }
      return { prompts: outcome, incomplete: false };
    } catch (error) {
      return this.failed(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    await this.reader.close?.();
  }

  private failed(error: unknown): BoundedPromptResult {
    const errorObj = error instanceof Error ? error : new Error(String(error));
    logger.error('SEARCH', 'Prompt search failed; returning without prompt matches', {}, errorObj);
    return { prompts: [], incomplete: true, reason: 'error' };
  }
}
