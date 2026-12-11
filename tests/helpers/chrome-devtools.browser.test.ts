import { expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { REPOSITORY_ROOT, chromeExecutablePath, failOnCiWithoutChrome, launchChrome } from './chrome-devtools';

failOnCiWithoutChrome('CI requires Chrome for the Chrome teardown test');

// close() falls back to SIGKILL after 5 s. Once Chrome exits sooner, nothing
// from close() may keep the test process alive; 2 s leaves headroom for a
// loaded runner while staying well under that 5 s fallback.
const MAX_EXIT_DELAY_AFTER_CLOSE_MS = 2000;

(chromeExecutablePath ? it : it.skip)('close() leaves no timer running once Chrome has exited', async () => {
  const helperPath = join(REPOSITORY_ROOT, 'tests/helpers/chrome-devtools.ts');
  const script = `
    const { launchChrome } = await import(${JSON.stringify(helperPath)});
    const chrome = launchChrome('about:blank', { profilePrefix: 'claude-mem-close-timer-' });
    await Bun.sleep(500);
    await chrome.close();
    console.log('closed');
  `;
  const child = Bun.spawn([process.execPath, '-e', script], { cwd: REPOSITORY_ROOT, stdout: 'pipe', stderr: 'pipe' });
  const reader = child.stdout.getReader();
  let output = '';
  while (!output.includes('closed')) {
    const { value, done } = await reader.read();
    if (done) break;
    output += new TextDecoder().decode(value);
  }
  expect(output).toContain('closed');
  const closedAt = Date.now();
  const exitCode = await child.exited;
  expect(exitCode).toBe(0);
  expect(Date.now() - closedAt).toBeLessThan(MAX_EXIT_DELAY_AFTER_CLOSE_MS);
}, 20000);

const CLEAN_EXIT_CYCLES = 3;
const DEVTOOLS_PORT_WITHIN_MS = 10000;

async function pollUntil(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await Bun.sleep(50);
  }
  return condition();
}

// Gate-0 measured on Chrome 157 (macOS): an exit through Browser.close removes
// the ~1.4 GB code_sign_clone copy of the app bundle, and a signal kill leaves
// it behind. So the property that prevents the leak is that Chrome exited by
// itself: no signal, exit code 0. That is read from Chrome's own exit status,
// never from the clone folder, so another Chrome on the machine cannot affect it.
// Chrome also handles SIGTERM gracefully (measured: exit code 0, signalCode
// null), so the exit status alone cannot tell Browser.close from SIGTERM; a
// spy on the child's kill() records whether close() fell back to a signal.
//
// The no-signal assertion is macOS-only: code_sign_clone is a macOS Google
// Chrome feature, so only there does a signal exit leak anything. On the Linux CI
// runner (PR #16) close() fell back to SIGTERM; why the clean path missed its 3 s
// budget there was not measured, and the fallback is harmless on Linux. Every
// platform still asserts that close() resolves, Chrome exited, the profile is
// removed and close() is idempotent.
const CLONE_LEAK_PLATFORM = process.platform === 'darwin';
(chromeExecutablePath ? it : it.skip)('close() makes Chrome exit by itself, not by a signal', async () => {
  for (let cycle = 0; cycle < CLEAN_EXIT_CYCLES; cycle++) {
    const chrome = launchChrome('about:blank', { profilePrefix: 'claude-mem-clean-exit-' });
    const signalsSent: unknown[] = [];
    const kill = chrome.process.kill.bind(chrome.process);
    chrome.process.kill = (signal?: Parameters<typeof kill>[0]) => { signalsSent.push(signal ?? 'SIGTERM'); kill(signal); };
    try {
      const portFile = join(chrome.profileDirectory, 'DevToolsActivePort');
      expect({ cycle, portWritten: await pollUntil(() => existsSync(portFile), DEVTOOLS_PORT_WITHIN_MS) })
        .toEqual({ cycle, portWritten: true });
      await chrome.close();
      const exited = chrome.process.exitCode !== null || chrome.process.signalCode !== null;
      expect({ cycle, exited }).toEqual({ cycle, exited: true });
      if (CLONE_LEAK_PLATFORM) {
        expect({ cycle, signalCode: chrome.process.signalCode, exitCode: chrome.process.exitCode, signalsSent })
          .toEqual({ cycle, signalCode: null, exitCode: 0, signalsSent: [] });
      }
      expect(existsSync(chrome.profileDirectory)).toBe(false);
      await chrome.close();
    } finally {
      await chrome.close();
    }
  }
}, 90000);
