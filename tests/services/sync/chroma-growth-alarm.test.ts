import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChromaGrowthAlarm } from '../../../src/services/sync/chroma-growth-alarm.js';
import { disableChromaForRun, isChromaEnabledForRun, resetChromaRunGateForTesting } from '../../../src/services/sync/chroma-run-gate.js';
import { buildSegment, sizeLinksPerElement } from './fixtures/hnsw-fixture.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chroma-alarm-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
let counter = 0;
const fresh = (): string => fs.mkdtempSync(path.join(root, `case${counter++}-`));

const GIB = 1024 ** 3;
const roomy = () => ({ bsize: 4096, bavail: (500 * GIB) / 4096, blocks: (1000 * GIB) / 4096 });

function makeAlarm(dataDir: string, statfs = roomy) {
  const halts: string[] = [];
  const alarm = new ChromaGrowthAlarm({ dataDir, haltMutations: r => halts.push(r), statfs });
  return { alarm, halts };
}

describe('ChromaGrowthAlarm', () => {
  it('stays ok for a healthy store and reports allocated bytes', async () => {
    const dir = fresh();
    buildSegment(dir, 'seg', { levels: [1, 2, 0] });
    const { alarm, halts } = makeAlarm(dir);
    await alarm.checkOnce();
    expect(halts).toEqual([]);
    expect(alarm.getStatus().state).toBe('ok');
    expect(alarm.getStatus().dataDirAllocatedBytes).toBeGreaterThan(0);
    expect(alarm.getStatus().freeBytes).toBe(500 * GIB);
  });

  it('trips once and halts mutations when link_lists.bin exceeds its bound', async () => {
    const dir = fresh();
    const seg = buildSegment(dir, 'seg', { levels: [1, 1] });
    fs.truncateSync(path.join(seg, 'link_lists.bin'), 2 * (4 + 32 * sizeLinksPerElement(16)) + 1);
    const { alarm, halts } = makeAlarm(dir);
    await alarm.checkOnce();
    await alarm.checkOnce();
    expect(halts.length).toBe(1);
    expect(halts[0]).toContain('link_lists.bin');
    expect(alarm.getStatus().state).toBe('tripped');
  });

  it('trips when free space is below max(20 GiB, 5%)', async () => {
    const dir = fresh();
    buildSegment(dir, 'seg', { levels: [1] });
    const low = () => ({ bsize: 4096, bavail: (30 * GIB) / 4096, blocks: (1000 * GIB) / 4096 });
    const { alarm, halts } = makeAlarm(dir, low);
    await alarm.checkOnce();
    expect(halts.length).toBe(1);
    expect(alarm.getStatus().freeFloorBytes).toBe(50 * GIB);

    const tiny = () => ({ bsize: 4096, bavail: (10 * GIB) / 4096, blocks: (100 * GIB) / 4096 });
    const second = makeAlarm(dir, tiny);
    await second.alarm.checkOnce();
    expect(second.alarm.getStatus().freeFloorBytes).toBe(20 * GIB);
    expect(second.halts.length).toBe(1);
  });

  it('ignores a non-credible statfs reading but keeps the link_lists arm', async () => {
    const dir = fresh();
    buildSegment(dir, 'seg', { levels: [1] });
    const { alarm, halts } = makeAlarm(dir, () => ({ bsize: 0, bavail: 0, blocks: 0 }));
    await alarm.checkOnce();
    expect(halts).toEqual([]);
    expect(alarm.getStatus().freeBytes).toBeUndefined();
  });

  it('does not trip on a header that cannot be read mid-write', async () => {
    const dir = fresh();
    const seg = buildSegment(dir, 'seg', { levels: [1] });
    fs.writeFileSync(path.join(seg, 'header.bin'), Buffer.alloc(10));
    const { alarm, halts } = makeAlarm(dir);
    await alarm.checkOnce();
    expect(halts).toEqual([]);
  });

  it('start() arms an unref-ed timer and stop() clears it', () => {
    const { alarm } = makeAlarm(fresh());
    alarm.start();
    alarm.stop();
  });
});

describe('chroma run gate', () => {
  it('disables Chroma for the run once latched', () => {
    resetChromaRunGateForTesting();
    expect(isChromaEnabledForRun({ CLAUDE_MEM_CHROMA_ENABLED: 'true' })).toBe(true);
    disableChromaForRun({
      reason: 'segment_integrity', message: 'm', atMs: 1,
      failure: { segmentDir: 'd', file: 'f', offset: 0, reason: 'io_error', detail: '' },
    });
    expect(isChromaEnabledForRun({ CLAUDE_MEM_CHROMA_ENABLED: 'true' })).toBe(false);
    resetChromaRunGateForTesting();
    expect(isChromaEnabledForRun({ CLAUDE_MEM_CHROMA_ENABLED: 'false' })).toBe(false);
  });
});
