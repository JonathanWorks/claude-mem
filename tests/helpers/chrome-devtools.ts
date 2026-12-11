import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Shared plumbing for the `*.browser.test.ts` files: find Chrome, compile a
 * TSX fixture, run it in an owned headless Chrome, and (when a test needs
 * native input) drive that page over the DevTools protocol.
 */

const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export const chromeExecutablePath: string | null = Bun.which('google-chrome') ?? Bun.which('chromium')
  ?? (existsSync(MAC_CHROME) ? MAC_CHROME : null);

export const REPOSITORY_ROOT = resolve(import.meta.dir, '../..');

/** CI must not silently skip the native browser regressions. */
export function failOnCiWithoutChrome(message: string): void {
  if (process.env.CI && !chromeExecutablePath) throw new Error(message);
}

/** Keeps a page's timers and rAF on schedule on a loaded runner. */
export const UNTHROTTLED_TIMER_FLAGS = ['--disable-background-timer-throttling', '--disable-renderer-backgrounding'];

const esbuildBinary = createRequire(import.meta.url).resolve(
  `@esbuild/${process.platform}-${process.arch}/${process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild'}`,
);

/**
 * Bundles TSX fixture source (resolved from the repository root) into one
 * browser IIFE. The one-shot compiler exits before Chrome starts, so no shared
 * esbuild service handle stays alive while the browser runs.
 */
export function compileBrowserFixture(fixtureSource: string): string {
  return execFileSync(esbuildBinary, [
    '--bundle', '--loader=tsx', '--platform=browser', '--format=iife',
    '--define:process.env.NODE_ENV="production"', '--log-level=error',
  ], { cwd: REPOSITORY_ROOT, input: fixtureSource, encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
}

export const FIXTURE_PAGE_HTML = '<div id="root"></div><script src="/fixture.js"></script>';
export const htmlResponse = (html: string) => new Response(html, { headers: { 'Content-Type': 'text/html' } });
export const scriptResponse = (script: string) => new Response(script, { headers: { 'Content-Type': 'application/javascript' } });

/** The real viewer page; it loads its bundle from `/viewer-bundle.js`. */
export function readViewerTemplateHtml(): string {
  return readFileSync(join(REPOSITORY_ROOT, 'src/ui/viewer-template.html'), 'utf8');
}

/** The viewer template's stylesheet, for fixtures that render one component. */
export function readViewerTemplateStyles(): string {
  const styles = readViewerTemplateHtml().match(/<style>([\s\S]*?)<\/style>/)?.[1];
  if (styles === undefined) throw new Error('viewer-template.html has no <style> block');
  return styles;
}

export interface OwnedChrome {
  readonly process: ReturnType<typeof Bun.spawn>;
  readonly profileDirectory: string;
  /**
   * Asks Chrome to quit through the DevTools protocol (Browser.close), then
   * falls back to SIGTERM and SIGKILL, and removes the profile. A clean quit
   * matters on macOS: Chrome removes its ~1.4 GB code_sign_clone copy only
   * then, and a signal leaves it behind. Safe to call twice; concurrent and
   * repeated calls share one shutdown.
   */
  close(): Promise<void>;
}

/** Budget for the Browser.close shutdown (waiting for the port plus Chrome exiting) before signals are used. */
const CLEAN_EXIT_TIMEOUT_MS = 3000;
/** How long Chrome gets to honor SIGTERM before SIGKILL. */
const SIGKILL_AFTER_MS = 5000;

type BunChild = ReturnType<typeof Bun.spawn>;

const hasExited = (child: BunChild): boolean => child.exitCode !== null || child.signalCode !== null;

/** Resolves true once `child` exits, or false after `milliseconds`; the timer never outlives the call. */
async function waitForExit(child: BunChild, milliseconds: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      child.exited.then(() => true),
      new Promise<boolean>(resolveTimeout => { timer = setTimeout(() => resolveTimeout(false), milliseconds); }),
    ]);
  } finally { clearTimeout(timer); }
}

/**
 * Polls the profile's DevToolsActivePort file (Chrome writes the port on line 1
 * and the browser target path on line 2). Returns null on timeout, or as soon
 * as `child` has exited, since a dead browser will never write it.
 */
async function readDevToolsActivePort(profileDirectory: string, timeoutMs: number, child?: BunChild):
  Promise<{ port: string; browserPath?: string } | null> {
  const portFile = join(profileDirectory, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (child && hasExited(child)) return null;
    if (existsSync(portFile)) {
      const [port, browserPath] = readFileSync(portFile, 'utf8').split('\n');
      if (/^\d+$/.test(port)) return { port, browserPath: browserPath || undefined };
    }
    await Bun.sleep(10);
  }
  return null;
}

/** Opens a DevTools socket to the browser target; the socket is closed again if it cannot open within `timeoutMs`. */
async function openBrowserSocket(endpoint: { port: string; browserPath?: string }, timeoutMs: number): Promise<WebSocket> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let socket: WebSocket | undefined;
  try {
    const url = endpoint.browserPath
      ? `ws://127.0.0.1:${endpoint.port}${endpoint.browserPath}`
      : (await (await fetch(`http://127.0.0.1:${endpoint.port}/json/version`, { signal: controller.signal })).json()).webSocketDebuggerUrl;
    const opening = new WebSocket(url);
    socket = opening;
    await new Promise<void>((resolveOpen, rejectOpen) => {
      opening.addEventListener('open', () => resolveOpen(), { once: true });
      opening.addEventListener('error', () => rejectOpen(new Error('CDP connection failed')), { once: true });
      controller.signal.addEventListener('abort', () => rejectOpen(new Error('CDP connection timed out')), { once: true });
    });
    return opening;
  } catch (error) {
    socket?.close();
    throw error;
  } finally { clearTimeout(timer); }
}

/** Browser.close, bounded by CLEAN_EXIT_TIMEOUT_MS. Resolves whether or not Chrome ended up exiting. */
async function closeBrowserCleanly(child: BunChild, profileDirectory: string): Promise<void> {
  const deadline = Date.now() + CLEAN_EXIT_TIMEOUT_MS;
  const remaining = () => Math.max(0, deadline - Date.now());
  let socket: WebSocket | undefined;
  try {
    const endpoint = await readDevToolsActivePort(profileDirectory, CLEAN_EXIT_TIMEOUT_MS, child);
    if (!endpoint) return;
    socket = await openBrowserSocket(endpoint, remaining());
    // Chrome may drop the socket before replying, so the reply is not awaited; the exit is the answer.
    socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    await waitForExit(child, remaining());
  } catch {
    // A hung, crashed or unreachable browser is what the signal fallback in close() is for.
  } finally { socket?.close(); }
}

/**
 * The helper owns --remote-debugging-port=0 (close() needs it, and
 * connectToPage reads it), so `extraFlags` must not set its own and
 * `remoteDebugging` is accepted for older callers but has no effect.
 */
export function launchChrome(pageUrl: string, options: {
  profilePrefix?: string; extraFlags?: string[]; remoteDebugging?: boolean;
} = {}): OwnedChrome {
  if (!chromeExecutablePath) throw new Error('Chrome is not installed');
  const profileDirectory = mkdtempSync(join(tmpdir(), options.profilePrefix ?? 'claude-mem-browser-'));
  const child = Bun.spawn([chromeExecutablePath, '--headless', '--no-sandbox', '--disable-gpu',
    '--disable-background-networking', '--no-first-run', ...(options.extraFlags ?? []),
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDirectory}`, pageUrl], { stdout: 'ignore', stderr: 'ignore' });
  const shutdown = async () => {
    if (!hasExited(child)) await closeBrowserCleanly(child, profileDirectory);
    if (!hasExited(child)) {
      child.kill();
      if (!await waitForExit(child, SIGKILL_AFTER_MS)) { child.kill('SIGKILL'); await child.exited; }
    }
    rmSync(profileDirectory, { recursive: true, force: true, maxRetries: 3 });
  };
  let closing: Promise<void> | undefined;
  return { process: child, profileDirectory, close: () => closing ??= shutdown() };
}

/** Resolves with `promise`, or rejects with `message` after `milliseconds`. */
export async function withTimeout<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

export interface DevToolsPage {
  send(method: string, params?: object): Promise<any>;
  /** Runtime.evaluate by value, awaiting promises; throws on a page exception. */
  evaluate(expression: string): Promise<any>;
  /** Waits four animation frames in the page. */
  settle(): Promise<void>;
  close(): void;
}

/** Connects to the page Chrome opened at `pageUrl`; Chrome must have been started by `launchChrome`. */
export async function connectToPage(chrome: OwnedChrome, pageUrl: string): Promise<DevToolsPage> {
  const endpoint = await readDevToolsActivePort(chrome.profileDirectory, 10000, chrome.process);
  if (!endpoint) throw new Error('Owned browser did not start');
  const { port } = endpoint;
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = targets.find((entry: any) => entry.type === 'page' && entry.url === pageUrl);
  if (!target) throw new Error('Owned browser page was not found');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((resolveOpen, rejectOpen) => {
    socket.addEventListener('open', () => resolveOpen(), { once: true });
    socket.addEventListener('error', () => rejectOpen(new Error('CDP connection failed')), { once: true });
  });
  let lastRequestId = 0;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  socket.addEventListener('message', event => {
    const data = JSON.parse(String(event.data));
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.error) request.reject(new Error(data.error.message));
    else request.resolve(data.result);
  });
  const send = (method: string, params: object = {}) => new Promise<any>((resolveSend, rejectSend) => {
    const id = ++lastRequestId;
    pending.set(id, { resolve: resolveSend, reject: rejectSend });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression: string) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result.result.value;
  };
  return {
    send, evaluate,
    settle: () => evaluate('new Promise(async resolve => { for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame); resolve(true); })'),
    close: () => socket.close(),
  };
}
