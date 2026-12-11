/**
 * Periodic guard against a runaway Chroma index (BRW-Y7MZXM): a link_lists.bin
 * past its own header-derived bound, or a nearly full volume, halts further
 * Chroma mutations for the run. The worker keeps running and queries are served.
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../utils/logger.js';
import { linkListsUpperBound, parseHnswHeader } from './hnsw-segment-validator.js';

export const GROWTH_ALARM_INTERVAL_MS = 5 * 60_000;
const FREE_FLOOR_ABSOLUTE_BYTES = 20 * 1024 ** 3;
const FREE_FLOOR_FRACTION = 0.05;

export interface GrowthAlarmStatus {
  state: 'idle' | 'ok' | 'tripped';
  lastCheckAtMs?: number;
  /** Blocks actually allocated (st_blocks * 512) across segment files, sparse-aware. */
  dataDirAllocatedBytes?: number;
  freeBytes?: number;
  freeFloorBytes?: number;
  reason?: string;
}

export interface StatfsReading {
  bsize: number;
  bavail: number;
  blocks: number;
}

export interface GrowthAlarmDeps {
  dataDir: string;
  haltMutations: (reason: string) => void;
  statfs?: (dir: string) => StatfsReading;
  now?: () => number;
  intervalMs?: number;
}

function defaultStatfs(dir: string): StatfsReading {
  const s = fs.statfsSync(dir);
  return { bsize: Number(s.bsize), bavail: Number(s.bavail), blocks: Number(s.blocks) };
}

export class ChromaGrowthAlarm {
  private timer: ReturnType<typeof setInterval> | null = null;
  private checking = false;
  private status: GrowthAlarmStatus = { state: 'idle' };
  private readonly statfs: (dir: string) => StatfsReading;
  private readonly now: () => number;

  constructor(private readonly deps: GrowthAlarmDeps) {
    this.statfs = deps.statfs ?? defaultStatfs;
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.checkOnce(), this.deps.intervalMs ?? GROWTH_ALARM_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  getStatus(): GrowthAlarmStatus {
    return { ...this.status };
  }

  /** One check. Skips if a previous tick is still running. A tripped alarm stays tripped. */
  async checkOnce(): Promise<void> {
    if (this.checking || this.status.state === 'tripped') return;
    this.checking = true;
    try {
      await this.runCheck();
    } catch (error) {
      logger.warn('CHROMA', 'Growth alarm check failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.checking = false;
    }
  }

  private async runCheck(): Promise<void> {
    const { allocated, overBound } = await this.scanSegments();
    const next: GrowthAlarmStatus = {
      state: 'ok',
      lastCheckAtMs: this.now(),
      dataDirAllocatedBytes: allocated,
    };

    const free = this.readFree();
    if (free) {
      next.freeBytes = free.freeBytes;
      next.freeFloorBytes = free.floorBytes;
    }

    let reason: string | null = overBound;
    if (!reason && free && free.freeBytes < free.floorBytes) {
      reason = `volume free space ${free.freeBytes} bytes is below the ${free.floorBytes} byte floor`;
    }
    if (reason) {
      next.state = 'tripped';
      next.reason = reason;
      this.status = next;
      logger.error('CHROMA', 'Chroma growth alarm tripped; halting Chroma mutations for this run', {
        reason,
        dataDirAllocatedBytes: allocated,
      });
      this.deps.haltMutations(reason);
      this.stop();
      return;
    }
    this.status = next;
  }

  private readFree(): { freeBytes: number; floorBytes: number } | null {
    let reading: StatfsReading;
    try {
      reading = this.statfs(this.deps.dataDir);
    } catch {
      return null;
    }
    // Bun <= 1.3.14 on darwin-x64 returns bsize 0 (bun#31133): skip this arm
    // rather than read it as a full disk; the link_lists arm still runs.
    if (![reading.bsize, reading.bavail, reading.blocks].every(Number.isFinite)
      || reading.bsize <= 0 || reading.bavail < 0) {
      return null;
    }
    return {
      freeBytes: reading.bavail * reading.bsize,
      floorBytes: Math.max(FREE_FLOOR_ABSOLUTE_BYTES, reading.blocks * reading.bsize * FREE_FLOOR_FRACTION),
    };
  }

  private async scanSegments(): Promise<{ allocated: number; overBound: string | null }> {
    let allocated = 0;
    let overBound: string | null = null;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(this.deps.dataDir, { withFileTypes: true });
    } catch {
      return { allocated, overBound };
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(this.deps.dataDir, entry.name);
      let linkStat: fs.Stats;
      try {
        linkStat = await fs.promises.stat(path.join(dir, 'link_lists.bin'));
      } catch {
        continue;
      }
      allocated += linkStat.blocks * 512;
      if (overBound) continue;
      try {
        const header = parseHnswHeader(await fs.promises.readFile(path.join(dir, 'header.bin')));
        const bound = linkListsUpperBound(header);
        if (linkStat.size > bound) {
          overBound = `${path.join(dir, 'link_lists.bin')} is ${linkStat.size} bytes, above its bound of ${bound}`;
        }
      } catch (error) {
        // header.bin is rewritten during a save; an unreadable one is not growth evidence.
        logger.warn('CHROMA', 'Growth alarm could not read a segment header', {
          segmentDir: dir,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { allocated, overBound };
  }
}
