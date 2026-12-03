import { retainTextHeadTail } from '../../shared/text-truncation.js';
import { buildObservationPromptParts, renderObservationPrompt, type ObservationPromptParts } from '../../sdk/prompts.js';
import { logger } from '../../utils/logger.js';
import type { PendingMessageWithId } from '../worker-types.js';

export function observationMetadata(message: PendingMessageWithId): string {
  return `Observation metadata: ${JSON.stringify({ pendingId: message._persistentId,
    timestamp: message._originalTimestamp, promptNumber: message.prompt_number,
    agentId: message.agentId, agentType: message.agentType, toolUseId: message.toolUseId })}\n`;
}

export function queuedObservationParts(message: PendingMessageWithId): ObservationPromptParts {
  return buildObservationPromptParts({ id: message._persistentId,
    tool_name: message.tool_name!, tool_input: message.tool_input,
    tool_output: message.tool_response, created_at_epoch: message._originalTimestamp,
    cwd: message.cwd });
}

/**
 * Bound one observation, with its metadata line, to `maxChars` when rendered
 * alone. Keeps structure and metadata; an exceptional oversized single item
 * uses explicit elision.
 */
export function boundObservationParts(parts: ObservationPromptParts, maxChars: number, metadata = ''): ObservationPromptParts {
  const prompt = metadata + renderObservationPrompt(parts);
  if (prompt.length <= maxChars) return parts;
  const shrinkField = (text: string, budget: number): string => {
    if (text.length <= budget) return text;
    const headChars = Math.floor(budget / 2);
    const { head, tail } = retainTextHeadTail(text, headChars, budget - headChars);
    return `${head}<elided chars="${text.length - head.length - tail.length}" />${tail}`;
  };
  const shrink = (budget: number): ObservationPromptParts => ({ ...parts,
    parameters: shrinkField(parts.parameters, budget), outcome: shrinkField(parts.outcome, budget) });
  const shrunkChars = (budget: number) => (metadata + renderObservationPrompt(shrink(budget))).length;
  if (shrunkChars(0) > maxChars) {
    // The wrapper alone (tool name, cwd, metadata) is over budget. That is the
    // same on every retry, so send it with both fields elided rather than
    // fail a turn that can never fit; the budget only bounds batching.
    logger.warn('SDK', 'Codex observation metadata exceeds the batch character limit; sending it with both fields elided', {
      boundedChars: shrunkChars(0), maxChars,
    });
    return shrink(0);
  }
  let low = 0, high = maxChars;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (shrunkChars(mid) <= maxChars) low = mid;
    else high = mid - 1;
  }
  const bounded = shrink(low);
  logger.debug('SDK', 'Codex observation elided to batch limit', { originalChars: prompt.length, boundedChars: shrunkChars(low), maxChars });
  return bounded;
}

export function boundObservationPrompt(parts: ObservationPromptParts, maxChars: number, metadata = ''): string {
  return metadata + renderObservationPrompt(boundObservationParts(parts, maxChars, metadata));
}

/**
 * Storage has one attribution context per reply (prompt number, project root,
 * agent), so a change in any of them is a batch barrier. Rows loaded from the
 * tool_uses ledger are held to the same rule as live rows: a reply files all
 * its observations under one prompt number.
 */
export function sameObservationContext(first: PendingMessageWithId, next: PendingMessageWithId): boolean {
  return next.type === 'observation' && first.prompt_number === next.prompt_number
    && first.cwd === next.cwd
    && first.agentId === next.agentId && first.agentType === next.agentType;
}
