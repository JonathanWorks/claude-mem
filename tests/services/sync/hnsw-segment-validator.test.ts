import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HNSW_HEADER_BYTES,
  linkListsUpperBound,
  parseHnswHeader,
  validateChromaDataDir,
  validateSegmentDir,
} from '../../../src/services/sync/hnsw-segment-validator.js';
import { buildHeader, buildSegment, sizeLinksPerElement } from './fixtures/hnsw-fixture.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hnsw-validator-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
let counter = 0;
const fresh = (): string => fs.mkdtempSync(path.join(root, `case${counter++}-`));
const SPE = sizeLinksPerElement(16);

describe('parseHnswHeader', () => {
  it('round-trips every field', () => {
    const h = parseHnswHeader(buildHeader({ levels: [0, 1, 3], M: 16, dim: 4 }));
    expect(h.version).toBe(1);
    expect(h.curElementCount).toBe(3);
    expect(h.maxM).toBe(16);
    expect(h.maxM0).toBe(32);
    expect(h.M).toBe(16);
    expect(h.maxLevel).toBe(3);
    expect(h.mult).toBeCloseTo(1 / Math.log(16), 10);
    expect(h.efConstruction).toBe(100);
    expect(h.sizeLinksPerElement).toBe(68);
  });

  it('rejects wrong length and version', () => {
    expect(() => parseHnswHeader(Buffer.alloc(HNSW_HEADER_BYTES - 1))).toThrow();
    expect(() => parseHnswHeader(Buffer.alloc(HNSW_HEADER_BYTES + 1))).toThrow();
    const bad = buildHeader({ levels: [0] });
    bad.writeInt32LE(2, 0);
    expect(() => parseHnswHeader(bad)).toThrow(/version/);
  });

  it('rejects maxM 0 and count above capacity', () => {
    const noM = buildHeader({ levels: [0] });
    noM.writeBigUInt64LE(0n, 60);
    expect(() => parseHnswHeader(noM)).toThrow(/maxM/);
    const over = buildHeader({ levels: [0] });
    over.writeBigUInt64LE(5n, 12);
    over.writeBigUInt64LE(9n, 20);
    expect(() => parseHnswHeader(over)).toThrow(/cur_element_count/);
  });
});

describe('validateSegmentDir', () => {
  it('passes a valid mixed-level segment and an empty one', async () => {
    const dir = buildSegment(fresh(), 'seg', { levels: [0, 1, 2, 0, 3, 0, 1] });
    expect((await validateSegmentDir(dir)).ok).toBe(true);
    const empty = buildSegment(fresh(), 'seg', { levels: [] });
    expect((await validateSegmentDir(empty)).ok).toBe(true);
  });

  it('passes with a tiny chunk window', async () => {
    const dir = buildSegment(fresh(), 'seg', { levels: [0, 1, 2, 0, 3, 1, 1, 0] });
    expect((await validateSegmentDir(dir, { chunkBytes: 16 })).ok).toBe(true);
  });

  it('fails a link_lists cut mid-body at that entry', async () => {
    const dir = buildSegment(fresh(), 'seg', { levels: [1, 1, 1] });
    const file = path.join(dir, 'link_lists.bin');
    fs.truncateSync(file, 2 * (4 + SPE) + 4 + 10);
    const r = await validateSegmentDir(dir);
    expect(r.failure?.reason).toBe('link_lists_truncated');
    expect(r.failure?.offset).toBe(2 * (4 + SPE));
  });

  it('fails a link_lists cut mid-prefix', async () => {
    const dir = buildSegment(fresh(), 'seg', { levels: [1, 1] });
    fs.truncateSync(path.join(dir, 'link_lists.bin'), 4 + SPE + 2);
    const r = await validateSegmentDir(dir);
    expect(r.failure?.reason).toBe('link_lists_truncated');
    expect(r.failure?.offset).toBe(4 + SPE);
  });

  function patchPrefix(dir: string, offset: number, value: number): void {
    const fd = fs.openSync(path.join(dir, 'link_lists.bin'), 'r+');
    const b = Buffer.alloc(4);
    b.writeUInt32LE(value, 0);
    fs.writeSync(fd, b, 0, 4, offset);
    fs.closeSync(fd);
  }

  it('fails garbage prefixes with the right reason and offset', async () => {
    const second = 4 + SPE;
    const cases: Array<[number, string]> = [
      [0xdeadbeef, 'link_prefix_not_multiple'],
      [70, 'link_prefix_not_multiple'],
      [33 * SPE, 'link_prefix_over_level_cap'],
    ];
    for (const [value, reason] of cases) {
      const dir = buildSegment(fresh(), 'seg', { levels: [1, 1, 1] });
      patchPrefix(dir, second, value);
      const r = await validateSegmentDir(dir);
      expect(r.failure?.reason).toBe(reason);
      expect(r.failure?.offset).toBe(second);
    }
  });

  it('fails when the file has fewer or more entries than the header says', async () => {
    const few = buildSegment(fresh(), 'seg', { levels: [1, 1, 1], headerCount: 4 });
    expect((await validateSegmentDir(few)).failure?.reason).toBe('link_lists_truncated');
    const many = buildSegment(fresh(), 'seg', { levels: [1, 1, 1], headerCount: 2 });
    const r = await validateSegmentDir(many);
    expect(r.failure?.reason).toBe('link_lists_trailing_bytes');
    expect(r.failure?.offset).toBe(2 * (4 + SPE));
  });

  it('fails a short data_level0.bin', async () => {
    const dir = buildSegment(fresh(), 'seg', { levels: [0, 0, 0] });
    fs.truncateSync(path.join(dir, 'data_level0.bin'), 10);
    expect((await validateSegmentDir(dir)).failure?.reason).toBe('data_level0_short');
  });

  it('returns fast on a 1 TB sparse file with a garbage prefix', async () => {
    const dir = buildSegment(fresh(), 'seg', { levels: [1, 0] });
    patchPrefix(dir, 0, 0xffffffff);
    fs.truncateSync(path.join(dir, 'link_lists.bin'), 1024 ** 4);
    const started = Date.now();
    const r = await validateSegmentDir(dir);
    expect(r.failure?.reason).toBe('link_prefix_not_multiple');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('bounds link_lists by N*(4+32*spe)', () => {
    const h = parseHnswHeader(buildHeader({ levels: [0, 0] }));
    expect(linkListsUpperBound(h)).toBe(2 * (4 + 32 * SPE));
  });
});

describe('validateChromaDataDir', () => {
  it('treats a missing dir as ok', async () => {
    expect((await validateChromaDataDir(path.join(root, 'nope'))).ok).toBe(true);
  });

  it('names the failing segment and skips dirs without link_lists', async () => {
    const data = fresh();
    buildSegment(data, 'a-good', { levels: [1, 0] });
    const bad = buildSegment(data, 'b-bad', { levels: [1, 0] });
    fs.truncateSync(path.join(bad, 'link_lists.bin'), 5);
    const partial = buildSegment(data, 'c-partial', { levels: [1] });
    fs.rmSync(path.join(partial, 'link_lists.bin'));
    const r = await validateChromaDataDir(data);
    expect(r.ok).toBe(false);
    expect(r.failure?.segmentDir).toBe(bad);
    expect(r.failure?.file).toBe(path.join(bad, 'link_lists.bin'));

    fs.rmSync(bad, { recursive: true });
    const ok = await validateChromaDataDir(data);
    expect(ok.ok).toBe(true);
    expect(ok.segmentsChecked).toBe(1);
  });
});
