/**
 * Process-wide latch: once a Chroma segment fails its integrity check, Chroma
 * stays OFF for the rest of this worker run, by the same path as
 * CLAUDE_MEM_CHROMA_ENABLED=false (SQLite-only search). Never repaired here.
 */

import { logger } from '../../utils/logger.js';
import { CHROMA_INDEX_CORRUPT_REMEDIATION, recordDependencyStatus } from '../../shared/dependency-health.js';
import { validateChromaDataDir, type SegmentValidationFailure } from './hnsw-segment-validator.js';

export interface ChromaRunDisable {
  reason: 'segment_integrity';
  message: string;
  atMs: number;
  failure: SegmentValidationFailure;
}

export interface ChromaIntegrityStatus {
  state: 'unchecked' | 'ok' | 'failed';
  checkedAtMs?: number;
  durationMs?: number;
  segments?: number;
  failure?: SegmentValidationFailure;
}

let runDisable: ChromaRunDisable | null = null;
let integrity: ChromaIntegrityStatus = { state: 'unchecked' };

export function disableChromaForRun(disable: ChromaRunDisable): void {
  runDisable ??= disable;
}

export function getChromaRunDisable(): ChromaRunDisable | null {
  return runDisable;
}

export function setChromaIntegrityStatus(status: ChromaIntegrityStatus): void {
  integrity = status;
}

export function getChromaIntegrityStatus(): ChromaIntegrityStatus {
  return integrity;
}

/** True when settings allow Chroma and no integrity failure has latched it off this run. */
export function isChromaEnabledForRun(settings: { CLAUDE_MEM_CHROMA_ENABLED: string }): boolean {
  return settings.CLAUDE_MEM_CHROMA_ENABLED !== 'false' && runDisable === null;
}

/**
 * Validate every HNSW segment under `dataDir`. Called only from
 * ChromaMcpManager.connectInternal, under the writer lock, after the orphan
 * reclaim and immediately before chroma-mcp is spawned. On failure: latch Chroma off for
 * this run, log the file and first bad offset, and record the dependency status.
 * Returns true when the store is safe to open.
 */
export async function checkChromaStoreIntegrity(dataDir: string): Promise<boolean> {
  const result = await validateChromaDataDir(dataDir);
  const checkedAtMs = Date.now();
  if (result.ok) {
    setChromaIntegrityStatus({ state: 'ok', checkedAtMs, durationMs: result.durationMs, segments: result.segmentsChecked });
    logger.info('CHROMA', 'Chroma segment integrity check passed', {
      segments: result.segmentsChecked, durationMs: result.durationMs,
    });
    return true;
  }
  const failure = result.failure!;
  const message = `Chroma segment failed integrity check (${failure.reason}) in ${failure.file} at byte ${failure.offset}: ${failure.detail}`;
  setChromaIntegrityStatus({
    state: 'failed', checkedAtMs, durationMs: result.durationMs, segments: result.segmentsChecked, failure,
  });
  disableChromaForRun({ reason: 'segment_integrity', message, atMs: checkedAtMs, failure });
  logger.error('CHROMA', `${message}; Chroma is OFF for this run (SQLite-only search)`, {
    file: failure.file, offset: failure.offset, reason: failure.reason,
  });
  recordDependencyStatus('chroma', 'vector_search_unavailable', message, CHROMA_INDEX_CORRUPT_REMEDIATION);
  return false;
}

export function resetChromaRunGateForTesting(): void {
  runDisable = null;
  integrity = { state: 'unchecked' };
}
