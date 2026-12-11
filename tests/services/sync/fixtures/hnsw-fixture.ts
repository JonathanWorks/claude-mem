import fs from 'node:fs';
import path from 'node:path';

export interface SegmentSpec {
  /** hnswlib M; maxM_ = M, maxM0_ = 2*M. */
  M?: number;
  dim?: number;
  /** Level of each element (0 = no link list). */
  levels: number[];
  /** Overrides for the header's cur_element_count (default levels.length). */
  headerCount?: number;
}

export function sizeLinksPerElement(M: number): number {
  return M * 4 + 4;
}

/** Byte-exact header.bin from the HEADER_FIELDS layout in hnswalg.h. */
export function buildHeader(spec: SegmentSpec): Buffer {
  const M = spec.M ?? 16;
  const dim = spec.dim ?? 4;
  const count = spec.headerCount ?? spec.levels.length;
  const sizeDataPerElement = (2 * M) * 4 + 4 + dim * 4 + 8;
  const buf = Buffer.alloc(100);
  buf.writeInt32LE(1, 0);
  buf.writeBigUInt64LE(0n, 4);
  buf.writeBigUInt64LE(BigInt(Math.max(count, 1000)), 12);
  buf.writeBigUInt64LE(BigInt(count), 20);
  buf.writeBigUInt64LE(BigInt(sizeDataPerElement), 28);
  buf.writeBigUInt64LE(BigInt(sizeDataPerElement - 8), 36);
  buf.writeBigUInt64LE(BigInt((2 * M) * 4 + 4), 44);
  buf.writeInt32LE(Math.max(0, ...spec.levels), 52);
  buf.writeUInt32LE(0, 56);
  buf.writeBigUInt64LE(BigInt(M), 60);
  buf.writeBigUInt64LE(BigInt(2 * M), 68);
  buf.writeBigUInt64LE(BigInt(M), 76);
  buf.writeDoubleLE(1 / Math.log(M), 84);
  buf.writeBigUInt64LE(100n, 92);
  return buf;
}

export function buildLinkLists(M: number, levels: number[]): Buffer {
  const parts: Buffer[] = [];
  for (const level of levels) {
    const size = level > 0 ? sizeLinksPerElement(M) * level : 0;
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(size, 0);
    parts.push(prefix, Buffer.alloc(size, 0x11));
  }
  return Buffer.concat(parts);
}

/** Write a healthy segment dir; returns its path. */
export function buildSegment(parent: string, name: string, spec: SegmentSpec): string {
  const M = spec.M ?? 16;
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  const header = buildHeader(spec);
  fs.writeFileSync(path.join(dir, 'header.bin'), header);
  const sizeData = Number(header.readBigUInt64LE(28));
  fs.writeFileSync(path.join(dir, 'data_level0.bin'), Buffer.alloc((spec.headerCount ?? spec.levels.length) * sizeData));
  fs.writeFileSync(path.join(dir, 'length.bin'), Buffer.alloc(spec.levels.length * 4));
  fs.writeFileSync(path.join(dir, 'link_lists.bin'), buildLinkLists(M, spec.levels));
  return dir;
}
