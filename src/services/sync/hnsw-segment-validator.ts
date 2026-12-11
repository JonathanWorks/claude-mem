/**
 * Integrity check for Chroma's persisted HNSW segments (BRW-Y7MZXM).
 *
 * Source of truth for the layout: chroma-core/hnswlib `hnswalg.h`
 * (HEADER_FIELDS, the header write in saveIndex, loadLinkLists). persistDirty
 * rewrites link_lists.bin entries in place with no atomicity and no fsync, and
 * loadLinkLists trusts every u32 size prefix, so a cut-off save leaves garbage
 * prefixes that the next load turns into huge allocations and a file that grows
 * to terabytes. This module only READS: it never repairs or deletes a segment.
 *
 * link_lists.bin is, for each element i < cur_element_count, a u32 size followed
 * by `size` bytes. size is 0 or size_links_per_element * level (level <= 32).
 * Only the 4-byte prefixes are parsed; bodies are skipped by offset arithmetic,
 * so a garbage prefix fails before any seek into a multi-terabyte tail.
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../utils/logger.js';

export const HNSW_HEADER_BYTES = 100;
export const HNSW_MAX_LEVEL = 32;
const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
const U32_MAX = 0xffffffff;

export interface HnswHeader {
  version: number;
  offsetLevel0: number;
  maxElements: number;
  curElementCount: number;
  sizeDataPerElement: number;
  labelOffset: number;
  offsetData: number;
  maxLevel: number;
  enterpointNode: number;
  maxM: number;
  maxM0: number;
  M: number;
  mult: number;
  efConstruction: number;
  /** maxM * 4 + 4: the unit every link-list size must be a multiple of. */
  sizeLinksPerElement: number;
}

export type SegmentFailureReason =
  | 'header_unreadable'
  | 'bad_version'
  | 'header_nonsense'
  | 'link_prefix_not_multiple'
  | 'link_prefix_over_level_cap'
  | 'link_lists_truncated'
  | 'link_lists_trailing_bytes'
  | 'data_level0_short'
  | 'io_error';

export interface SegmentValidationFailure {
  segmentDir: string;
  file: string;
  offset: number;
  reason: SegmentFailureReason;
  detail: string;
}

export interface SegmentValidationResult {
  ok: boolean;
  segmentsChecked: number;
  durationMs: number;
  failure?: SegmentValidationFailure;
}

class HeaderError extends Error {
  constructor(readonly reason: SegmentFailureReason, readonly offset: number, message: string) {
    super(message);
  }
}

function readU64(buf: Buffer, offset: number, field: string): number {
  const value = buf.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new HeaderError('header_nonsense', offset, `${field}=${value} exceeds the safe integer range`);
  }
  return Number(value);
}

/** Parse the 100-byte little-endian header.bin. Throws HeaderError on nonsense. */
export function parseHnswHeader(buf: Buffer): HnswHeader {
  if (buf.length !== HNSW_HEADER_BYTES) {
    throw new HeaderError('header_unreadable', 0, `header.bin is ${buf.length} bytes, expected ${HNSW_HEADER_BYTES}`);
  }
  const version = buf.readInt32LE(0);
  if (version !== 1) {
    throw new HeaderError('bad_version', 0, `persistence version ${version}, expected 1`);
  }
  const header = {
    version,
    offsetLevel0: readU64(buf, 4, 'offsetLevel0'),
    maxElements: readU64(buf, 12, 'max_elements'),
    curElementCount: readU64(buf, 20, 'cur_element_count'),
    sizeDataPerElement: readU64(buf, 28, 'size_data_per_element'),
    labelOffset: readU64(buf, 36, 'label_offset'),
    offsetData: readU64(buf, 44, 'offsetData'),
    maxLevel: buf.readInt32LE(52),
    enterpointNode: buf.readUInt32LE(56),
    maxM: readU64(buf, 60, 'maxM'),
    maxM0: readU64(buf, 68, 'maxM0'),
    M: readU64(buf, 76, 'M'),
    mult: buf.readDoubleLE(84),
    efConstruction: readU64(buf, 92, 'ef_construction'),
    sizeLinksPerElement: 0,
  };
  if (header.maxM < 1) {
    throw new HeaderError('header_nonsense', 60, `maxM=${header.maxM}`);
  }
  header.sizeLinksPerElement = header.maxM * 4 + 4;
  if (header.sizeLinksPerElement * HNSW_MAX_LEVEL > U32_MAX) {
    throw new HeaderError('header_nonsense', 60, `maxM=${header.maxM} overflows a u32 link-list size`);
  }
  if (header.curElementCount > header.maxElements) {
    throw new HeaderError(
      'header_nonsense', 20,
      `cur_element_count=${header.curElementCount} exceeds max_elements=${header.maxElements}`
    );
  }
  return header;
}

/** The largest link_lists.bin a healthy segment with this header can have: N*(4+32*spe). */
export function linkListsUpperBound(header: HnswHeader): number {
  return header.curElementCount * (4 + HNSW_MAX_LEVEL * header.sizeLinksPerElement);
}

function failure(segmentDir: string, file: string, offset: number, reason: SegmentFailureReason, detail: string): SegmentValidationFailure {
  return { segmentDir, file: path.join(segmentDir, file), offset, reason, detail };
}

function result(ok: boolean, segmentsChecked: number, startedAt: number, fail?: SegmentValidationFailure): SegmentValidationResult {
  return { ok, segmentsChecked, durationMs: Date.now() - startedAt, ...(fail ? { failure: fail } : {}) };
}

async function validateLinkLists(
  segmentDir: string,
  header: HnswHeader,
  chunkBytes: number
): Promise<SegmentValidationFailure | null> {
  const file = 'link_lists.bin';
  const spe = header.sizeLinksPerElement;
  const levelCap = spe * HNSW_MAX_LEVEL;
  const handle = await fs.promises.open(path.join(segmentDir, file), 'r');
  try {
    const fileSize = (await handle.stat()).size;
    const window = Buffer.alloc(Math.max(4, chunkBytes));
    let windowStart = 0;
    let windowEnd = 0;
    let offset = 0;
    for (let i = 0; i < header.curElementCount; i++) {
      if (offset + 4 > fileSize) {
        return failure(segmentDir, file, offset, 'link_lists_truncated',
          `entry ${i} of ${header.curElementCount}: size prefix at ${offset} runs past end of file (${fileSize} bytes)`);
      }
      if (offset < windowStart || offset + 4 > windowEnd) {
        const want = Math.min(window.length, fileSize - offset);
        const { bytesRead } = await handle.read(window, 0, want, offset);
        windowStart = offset;
        windowEnd = offset + bytesRead;
        if (bytesRead < 4) {
          return failure(segmentDir, file, offset, 'link_lists_truncated', `short read of size prefix at ${offset}`);
        }
      }
      const size = window.readUInt32LE(offset - windowStart);
      if (size !== 0) {
        if (size % spe !== 0) {
          return failure(segmentDir, file, offset, 'link_prefix_not_multiple',
            `entry ${i}: size ${size} is not a multiple of ${spe}`);
        }
        if (size > levelCap) {
          return failure(segmentDir, file, offset, 'link_prefix_over_level_cap',
            `entry ${i}: size ${size} exceeds ${HNSW_MAX_LEVEL} levels (${levelCap})`);
        }
      }
      if (offset + 4 + size > fileSize) {
        return failure(segmentDir, file, offset, 'link_lists_truncated',
          `entry ${i}: body of ${size} bytes at ${offset + 4} runs past end of file (${fileSize} bytes)`);
      }
      offset += 4 + size;
    }
    if (offset !== fileSize) {
      return failure(segmentDir, file, offset, 'link_lists_trailing_bytes',
        `${header.curElementCount} entries end at ${offset} but the file is ${fileSize} bytes`);
    }
    return null;
  } finally {
    await handle.close();
  }
}

async function checkSegment(segmentDir: string, chunkBytes: number): Promise<SegmentValidationFailure | null> {
  let header: HnswHeader;
  try {
    header = parseHnswHeader(await fs.promises.readFile(path.join(segmentDir, 'header.bin')));
  } catch (error) {
    if (error instanceof HeaderError) {
      return failure(segmentDir, 'header.bin', error.offset, error.reason, error.message);
    }
    throw error;
  }

  const dataFile = path.join(segmentDir, 'data_level0.bin');
  const needed = header.curElementCount * header.sizeDataPerElement;
  let dataSize = -1;
  try {
    dataSize = (await fs.promises.stat(dataFile)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (dataSize < needed) {
    return failure(segmentDir, 'data_level0.bin', Math.max(dataSize, 0), 'data_level0_short',
      `data_level0.bin is ${dataSize < 0 ? 'missing' : `${dataSize} bytes`}, needs at least ${needed}`);
  }
  return validateLinkLists(segmentDir, header, chunkBytes);
}

/** Validate one segment dir (header.bin + link_lists.bin). Never throws on I/O: reports io_error. */
export async function validateSegmentDir(
  segmentDir: string,
  opts: { chunkBytes?: number } = {}
): Promise<SegmentValidationResult> {
  const startedAt = Date.now();
  try {
    const fail = await checkSegment(segmentDir, opts.chunkBytes ?? DEFAULT_CHUNK_BYTES);
    return result(fail === null, 1, startedAt, fail ?? undefined);
  } catch (error) {
    return result(false, 1, startedAt,
      failure(segmentDir, 'link_lists.bin', 0, 'io_error', error instanceof Error ? error.message : String(error)));
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.promises.access(file);
    return true;
  } catch {
    return false;
  }
}

/** Validate every segment dir under a Chroma persist dir; stops at the first failure. A missing dir is ok. */
export async function validateChromaDataDir(dataDir: string): Promise<SegmentValidationResult> {
  const startedAt = Date.now();
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dataDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result(true, 0, startedAt);
    return result(false, 0, startedAt,
      failure(dataDir, '', 0, 'io_error', error instanceof Error ? error.message : String(error)));
  }
  let segmentsChecked = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const segmentDir = path.join(dataDir, entry.name);
    if (!(await exists(path.join(segmentDir, 'header.bin'))) || !(await exists(path.join(segmentDir, 'link_lists.bin')))) {
      logger.debug('CHROMA', 'Skipping directory without header.bin and link_lists.bin', { segmentDir });
      continue;
    }
    const segment = await validateSegmentDir(segmentDir);
    segmentsChecked += 1;
    if (!segment.ok) return result(false, segmentsChecked, startedAt, segment.failure);
  }
  return result(true, segmentsChecked, startedAt);
}
