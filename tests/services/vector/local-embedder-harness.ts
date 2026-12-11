// Parent side of local-embedder-child.ts: spawns the child and speaks its
// line-delimited JSON protocol. Every child failure (exit, import error, API
// shape, onnxruntime error, malformed reply, timeout) is an EmbeddingChildError
// carrying the child's stderr. Whether the encode suite may skip is decided
// beforehand, positively, from the model cache (decideEncodeSuite), never from
// the kind of failure.
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { EmbeddingModel } from '../../../src/services/vector/models.js';

export type EmbedRole = 'query' | 'passage';

export class EmbeddingChildError extends Error {
  override name = 'EmbeddingChildError';
  constructor(message: string, readonly childStderr: string) {
    super(`${message}\nembedding child stderr:\n${childStderr.trim() || '(empty)'}`);
  }
}

export interface EmbedderChild {
  embed(texts: string[], role?: EmbedRole): Promise<Float32Array[]>;
  stderr(): string;
  close(): Promise<void>;
}

export interface SpawnOptions {
  /** Added to the child's environment. */
  env?: Record<string, string>;
  /** Replaces the default `bun local-embedder-child.ts`; for the harness's own tests. */
  command?: string[];
  /** Longest wait for one reply; the default covers a first-use model download. */
  timeoutMs?: number;
}

const DEFAULT_REPLY_TIMEOUT_MS = 180_000;

interface Reply {
  id: number;
  vectors?: number[][];
  error?: string;
}

interface Pending {
  resolve(reply: Reply): void;
  reject(error: Error): void;
}

function isReply(value: unknown): value is Reply {
  if (typeof value !== 'object' || value === null) return false;
  const { id, vectors, error } = value as Record<string, unknown>;
  return typeof id === 'number' && (Array.isArray(vectors) || typeof error === 'string');
}

export function spawnEmbedderChild(options: SpawnOptions = {}): EmbedderChild {
  const command = options.command ?? [process.execPath, path.join(import.meta.dir, 'local-embedder-child.ts')];
  const timeoutMs = options.timeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS;
  const child = Bun.spawn(command, {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...options.env },
  });
  const pending = new Map<number, Pending>();
  let stderrText = '';
  let failure: EmbeddingChildError | null = null;
  let nextId = 0;

  function failAll(error: EmbeddingChildError): void {
    failure ??= error;
    for (const waiter of pending.values()) waiter.reject(failure);
    pending.clear();
    child.kill();
  }

  function handleLine(line: string): void {
    // Anything not shaped like a reply (a library's log line) is not ours.
    if (!line.startsWith('{')) return;
    let reply: unknown;
    try {
      reply = JSON.parse(line);
    } catch {
      failAll(new EmbeddingChildError(`embedding child sent an unparseable reply: ${line.slice(0, 200)}`, stderrText));
      return;
    }
    if (!isReply(reply) || !pending.has(reply.id)) {
      failAll(new EmbeddingChildError(`embedding child sent an unexpected reply: ${line.slice(0, 200)}`, stderrText));
      return;
    }
    pending.get(reply.id)!.resolve(reply);
    pending.delete(reply.id);
  }

  async function readStdout(): Promise<void> {
    const decoder = new TextDecoder();
    let buffered = '';
    for await (const chunk of child.stdout) {
      buffered += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = buffered.indexOf('\n')) >= 0) {
        handleLine(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
      }
    }
  }

  async function readStderr(): Promise<void> {
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) {
      const text = decoder.decode(chunk, { stream: true });
      stderrText += text;
      process.stderr.write(text);
    }
  }

  const finished = (async () => {
    try {
      await Promise.all([readStdout(), readStderr()]);
      const exitCode = await child.exited;
      failAll(new EmbeddingChildError(`embedding child process exited (code ${exitCode})`, stderrText));
    } catch (error) {
      failAll(new EmbeddingChildError(`reading the embedding child failed: ${error}`, stderrText));
    }
  })();

  return {
    async embed(texts, role = 'passage') {
      if (failure) throw failure;
      const id = nextId++;
      const replied = new Promise<Reply>((resolve, reject) => pending.set(id, { resolve, reject }));
      const timer = setTimeout(
        () => failAll(new EmbeddingChildError(`embedding child gave no reply within ${timeoutMs} ms`, stderrText)),
        timeoutMs,
      );
      try {
        child.stdin.write(`${JSON.stringify({ id, texts, role })}\n`);
        child.stdin.flush();
      } catch (error) {
        failAll(new EmbeddingChildError(`cannot write to the embedding child: ${error}`, stderrText));
      }
      let reply: Reply;
      try {
        reply = await replied;
      } finally {
        clearTimeout(timer);
      }
      if (reply.error !== undefined) {
        throw new EmbeddingChildError(`embedding child reported an error: ${reply.error}`, stderrText);
      }
      return reply.vectors!.map(v => Float32Array.from(v));
    },
    stderr: () => stderrText,
    async close() {
      child.stdin.end();
      await finished;
    },
  };
}

export type ProbeOutcome =
  | { state: 'ready' }
  | { state: 'broken'; error: Error };

/** Embeds one text; any failure is 'broken', never a reason to skip. */
export async function probeEmbedder(embedder: Pick<EmbedderChild, 'embed'>): Promise<ProbeOutcome> {
  try {
    await embedder.embed(['probe']);
    return { state: 'ready' };
  } catch (error) {
    return { state: 'broken', error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/**
 * Where transformers.js caches model files: its `env.cacheDir` default, the
 * `.cache` directory in the installed package's root (src/env.js). Resolved
 * without importing the library, whose onnxruntime addon must stay out of the
 * `bun test` process. Null when the package cannot be found, which is a broken
 * dependency, not a missing model.
 */
export function transformersCacheDir(): string | null {
  let dir: string;
  try {
    dir = path.dirname(Bun.resolveSync('@huggingface/transformers', import.meta.dir));
  } catch {
    return null;
  }
  for (;; dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'package.json');
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).name === '@huggingface/transformers') {
      return path.join(dir, '.cache');
    }
    if (path.dirname(dir) === dir) return null;
  }
}

// The ONNX weights file transformers.js fetches for each dtype.
const WEIGHTS_FILE: Record<EmbeddingModel['dtype'], string> = { fp32: 'onnx/model.onnx' };

/** Files, relative to the model's directory in the cache, that a load reads. */
export function modelCacheFiles(model: EmbeddingModel): string[] {
  return ['config.json', 'tokenizer.json', 'tokenizer_config.json', WEIGHTS_FILE[model.dtype]];
}

function isNonEmptyFile(file: string): boolean {
  try {
    const stats = statSync(file);
    return stats.isFile() && stats.size > 0;
  } catch {
    return false;
  }
}

export type EncodeSuiteDecision = { run: true } | { run: false; reason: string };

/**
 * The encode suite skips only when the model's files are absent from the
 * transformers.js cache and the job does not require the model. Everything
 * else runs, so a failure of any kind with the model cached (import, API
 * shape, onnxruntime, exit, timeout, malformed reply) fails the suite. Reads
 * the cache only; never touches the network to decide.
 */
export function decideEncodeSuite(options: {
  cacheDir: string | null;
  model: EmbeddingModel;
  requireModel: boolean;
}): EncodeSuiteDecision {
  const { cacheDir, model, requireModel } = options;
  if (requireModel || cacheDir === null) return { run: true };
  const modelDir = path.join(cacheDir, model.repo);
  const missing = modelCacheFiles(model).filter(file => !isNonEmptyFile(path.join(modelDir, file)));
  if (missing.length === 0) return { run: true };
  return {
    run: false,
    reason: `model ${model.repo} is not in the transformers.js cache ${modelDir} (missing: ${missing.join(', ')})`,
  };
}
