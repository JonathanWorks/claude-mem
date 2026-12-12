import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * Tests for scripts/wt-publish-pr.sh, the wt pre-remove hook (brw-1e19bg).
 *
 * Every run uses a local bare "origin" and a fake `gh` first on PATH, so no
 * test reaches GitHub or a real remote. The fake logs each invocation to
 * $FAKE_GH_LOG; on a merge call it also logs the origin's feature-branch ref
 * so the test can see what the merge was bound to.
 */

const REPO_ROOT = join(import.meta.dir, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'wt-publish-pr.sh');
const BRANCH = 'feature/x';
const CREATE_URL = 'https://example.invalid/JonathanWorks/claude-mem/pull/42';

const FAKE_GH = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_GH_LOG"
key="$1 $2"
if [ "\${FAKE_GH_FAIL:-}" = "$key" ]; then
  echo "fake gh: $key failed" >&2
  exit 1
fi
case "$key" in
  "pr list")
    case "$*" in
      *"--state merged"*) printf '%s\\n' "\${FAKE_GH_MERGED-[]}" ;;
      *"--state open"*) printf '%s\\n' "\${FAKE_GH_OPEN:-[]}" ;;
      *) echo "fake gh: unexpected pr list: $*" >&2; exit 2 ;;
    esac ;;
  "pr create") echo "\${FAKE_GH_CREATE_URL:-}" ;;
  "pr merge")
    ref=$(git --git-dir="$FAKE_ORIGIN" rev-parse --verify -q "refs/heads/$FAKE_BRANCH" || echo absent)
    echo "ORIGIN_REF=$ref" >> "$FAKE_GH_LOG"
    echo "fake gh: merged" ;;
  *) echo "fake gh: unexpected command: $*" >&2; exit 2 ;;
esac
`;

const POSIX_ONLY = process.platform === 'win32' ? describe.skip : describe;

POSIX_ONLY('scripts/wt-publish-pr.sh', () => {
  let root: string;
  let origin: string;
  let work: string;
  let log: string;
  let env: Record<string, string>;

  function git(cwd: string, ...args: string[]): string {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`);
    }
    return result.stdout.trim();
  }

  function commit(cwd: string, file: string, content: string, message: string): void {
    writeFileSync(join(cwd, file), content);
    git(cwd, 'add', file);
    git(cwd, 'commit', '-q', '-m', message);
  }

  /** Clone origin into a fresh directory with the pwm base checked out. */
  function clone(name: string): string {
    const dir = join(root, name);
    git(root, 'clone', '-q', origin, dir);
    return dir;
  }

  function run(extra: Record<string, string> = {}) {
    writeFileSync(log, '');
    const result = spawnSync(SCRIPT, [], {
      cwd: work,
      env: { ...env, ...extra },
      encoding: 'utf8',
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      calls: readFileSync(log, 'utf8').split('\n').filter(Boolean),
    };
  }

  const merged = (calls: string[]) => calls.filter(c => c.startsWith('pr merge'));
  const created = (calls: string[]) => calls.filter(c => c.startsWith('pr create'));
  const originRef = () => {
    const result = spawnSync('git', ['--git-dir', origin, 'rev-parse', '--verify', '-q', `refs/heads/${BRANCH}`], {
      env,
      encoding: 'utf8',
    });
    return result.status === 0 ? result.stdout.trim() : null;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'claude-mem-wt-publish-'));
    origin = join(root, 'origin.git');
    log = join(root, 'gh.log');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), FAKE_GH);
    chmodSync(join(bin, 'gh'), 0o755);
    writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = pwm\n');
    env = {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      HOME: root,
      GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GH_TOKEN: 'fake',
      FAKE_GH_LOG: log,
      FAKE_ORIGIN: origin,
      FAKE_BRANCH: BRANCH,
      FAKE_GH_CREATE_URL: CREATE_URL,
      WT_PUBLISH_RETRY_DELAY: '0',
    };

    git(root, 'init', '-q', '--bare', origin);
    const seed = join(root, 'seed');
    mkdirSync(seed);
    git(seed, 'init', '-q');
    commit(seed, 'base.txt', 'base\n', 'base');
    git(seed, 'push', '-q', origin, 'pwm');

    work = clone('work');
    git(work, 'checkout', '-q', '-b', BRANCH);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const addWork = (content = 'feature\n') => commit(work, 'feat.txt', content, 'add feature');
  const headSha = () => git(work, 'rev-parse', 'HEAD');

  it('creates the PR, merges bound to the head sha, and deletes the remote branch', () => {
    addWork();
    const sha = headSha();
    const result = run();
    expect(result.status).toBe(0);
    const create = created(result.calls);
    expect(create).toHaveLength(1);
    expect(create[0]).toContain('-R JonathanWorks/claude-mem');
    expect(create[0]).toContain('--base pwm');
    expect(create[0]).toContain(`--head ${BRANCH}`);
    expect(merged(result.calls)).toEqual([
      `pr merge 42 -R JonathanWorks/claude-mem --merge --match-head-commit ${sha}`,
    ]);
    expect(result.calls).toContain(`ORIGIN_REF=${sha}`);
    expect(result.calls.join('\n')).not.toContain('--delete-branch');
    expect(originRef()).toBeNull();
  });

  it('merges an existing open PR whose head equals the local sha, without creating another', () => {
    addWork();
    const sha = headSha();
    const result = run({ FAKE_GH_OPEN: JSON.stringify([{ number: 7, headRefOid: sha }]) });
    expect(result.status).toBe(0);
    expect(created(result.calls)).toHaveLength(0);
    expect(merged(result.calls)).toEqual([
      `pr merge 7 -R JonathanWorks/claude-mem --merge --match-head-commit ${sha}`,
    ]);
  });

  it('fails without a PR or merge call when the push is rejected', () => {
    addWork();
    const hook = join(origin, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho "push blocked by test hook" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('push blocked by test hook');
    expect(created(result.calls)).toHaveLength(0);
    expect(merged(result.calls)).toHaveLength(0);
  });

  it('refuses a diverged remote branch, names the local commits, and never force-pushes', () => {
    addWork();
    const other = clone('other');
    git(other, 'checkout', '-q', '-b', BRANCH);
    commit(other, 'other.txt', 'other\n', 'unrelated remote work');
    git(other, 'push', '-q', 'origin', BRANCH);
    const remoteBefore = originRef();
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('add feature');
    expect(result.stderr).toContain('unrelated remote work');
    expect(originRef()).toBe(remoteBefore);
    expect(created(result.calls)).toHaveLength(0);
    expect(merged(result.calls)).toHaveLength(0);
  });

  it('fast-forward pushes when the remote branch is an ancestor of local HEAD', () => {
    addWork();
    git(work, 'push', '-q', 'origin', BRANCH);
    commit(work, 'more.txt', 'more\n', 'extend feature');
    const sha = headSha();
    const result = run();
    expect(result.status).toBe(0);
    expect(result.calls).toContain(`ORIGIN_REF=${sha}`);
    expect(merged(result.calls)).toHaveLength(1);
  });

  it('does not merge when the open PR head differs from the local sha', () => {
    addWork();
    const result = run({ FAKE_GH_OPEN: JSON.stringify([{ number: 7, headRefOid: 'deadbeef' }]) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('deadbeef');
    expect(merged(result.calls)).toHaveLength(0);
    expect(created(result.calls)).toHaveLength(0);
  });

  it('refuses when more than one open PR matches the branch', () => {
    addWork();
    const sha = headSha();
    const open = JSON.stringify([
      { number: 7, headRefOid: sha },
      { number: 8, headRefOid: sha },
    ]);
    const result = run({ FAKE_GH_OPEN: open });
    expect(result.status).not.toBe(0);
    expect(merged(result.calls)).toHaveLength(0);
  });

  const mergedCalls = (calls: string[]) => calls.filter(c => c.includes('--state merged'));

  it('exits 0 with no gh call when core already squash-merged the same content into origin/pwm', () => {
    addWork('feature\n');
    const other = clone('other');
    commit(other, 'feat.txt', 'feature\n', 'squash of feature');
    git(other, 'push', '-q', 'origin', 'pwm');
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('already in origin/pwm');
    expect(originRef()).toBeNull();
    expect(result.calls).toHaveLength(0);
  });

  describe('content present in origin/pwm after pwm moved on', () => {
    it('exits 0 with no gh call when later pwm commits do not overlap the work', () => {
      addWork('feature\n');
      const other = clone('other');
      commit(other, 'feat.txt', 'feature\n', 'squash of feature');
      commit(other, 'unrelated.txt', 'unrelated\n', 'pwm moved on');
      git(other, 'push', '-q', 'origin', 'pwm');
      const result = run();
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('already in origin/pwm');
      expect(originRef()).toBeNull();
      expect(result.calls).toHaveLength(0);
    });

    it('exits 0 for core RemoteSquash: remote head R != local sha with the same tree, squash in pwm', () => {
      addWork('feature\n');
      const local = headSha();
      const other = clone('other');
      commit(other, 'feat.txt', 'feature\n', 'remote head R');
      const remote = git(other, 'rev-parse', 'HEAD');
      expect(remote).not.toBe(local);
      git(other, 'push', '-q', 'origin', `${remote}:refs/pull/25/head`);
      git(other, 'reset', '-q', '--hard', 'origin/pwm');
      commit(other, 'feat.txt', 'feature\n', 'squash of R');
      commit(other, 'unrelated.txt', 'unrelated\n', 'pwm moved on');
      git(other, 'push', '-q', 'origin', 'pwm');
      const result = run({
        FAKE_GH_MERGED: JSON.stringify([{ number: 25, mergeCommit: { oid: remote } }]),
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('already in origin/pwm');
      expect(originRef()).toBeNull();
      expect(result.calls).toHaveLength(0);
    });
  });

  it('exits 1 when merging HEAD into origin/pwm conflicts, with no gh call, push, PR or merge', () => {
    addWork('feature\n');
    const other = clone('other');
    commit(other, 'feat.txt', 'a different feature\n', 'pwm added feat.txt differently');
    git(other, 'push', '-q', 'origin', 'pwm');
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('conflicts');
    expect(result.stdout).not.toContain('nothing to publish');
    expect(originRef()).toBeNull();
    expect(result.calls).toHaveLength(0);
  });

  describe('merged before, content absent from origin/pwm: stops loud, never republishes', () => {
    const expectStopped = (result: ReturnType<typeof run>, number: number, mergeCommit: string) => {
      expect(result.status).toBe(1);
      expect(mergedCalls(result.calls)).toHaveLength(1);
      expect(result.stderr).toContain(`PR #${number}`);
      expect(result.stderr).toContain(mergeCommit);
      expect(result.stderr).toContain('fresh branch');
      expect(result.stdout).not.toContain('nothing to publish');
      expect(originRef()).toBeNull();
      expect(created(result.calls)).toHaveLength(0);
      expect(merged(result.calls)).toHaveLength(0);
    };

    it('repro a: squash-merged PR reverted on pwm, branch amended to the same tree', () => {
      addWork();
      const prHead = headSha();
      const other = clone('other');
      commit(other, 'feat.txt', 'feature\n', 'squash of feature');
      const squash = git(other, 'rev-parse', 'HEAD');
      git(other, 'revert', '--no-edit', 'HEAD');
      git(other, 'push', '-q', 'origin', 'pwm');
      git(work, 'commit', '-q', '--amend', '-m', 'add feature again (re-land after revert)');
      expect(headSha()).not.toBe(prHead);
      const result = run({
        FAKE_GH_MERGED: JSON.stringify([{ number: 25, mergeCommit: { oid: squash } }]),
      });
      expectStopped(result, 25, squash);
    });

    it('repro b: rebase-merged 2-commit PR with only the first commit reverted on pwm', () => {
      commit(work, 'a.txt', 'a\n', 'part a');
      commit(work, 'b.txt', 'b\n', 'part b');
      const other = clone('other');
      commit(other, 'base.txt', 'x\n', 'pwm moved first');
      git(other, 'fetch', '-q', work, BRANCH);
      git(other, 'cherry-pick', 'FETCH_HEAD~1', 'FETCH_HEAD');
      const mergeCommit = git(other, 'rev-parse', 'HEAD');
      git(other, 'revert', '--no-edit', 'HEAD~1');
      commit(other, 'base.txt', 'y\n', 'pwm moved again');
      git(other, 'push', '-q', 'origin', 'pwm');
      const result = run({
        FAKE_GH_MERGED: JSON.stringify([{ number: 25, mergeCommit: { oid: mergeCommit } }]),
      });
      expectStopped(result, 25, mergeCommit);
    });

    it('repro c: --merge PR reverted on pwm, branch not amended (HEAD is an ancestor of origin/pwm)', () => {
      addWork();
      const prHead = headSha();
      git(work, 'push', '-q', 'origin', `${prHead}:refs/pull/25/head`);
      const other = clone('other');
      git(other, 'fetch', '-q', 'origin', 'refs/pull/25/head');
      git(other, 'merge', '-q', '--no-ff', '-m', 'merge PR25', 'FETCH_HEAD');
      const mergeCommit = git(other, 'rev-parse', 'HEAD');
      git(other, 'revert', '--no-edit', '-m', '1', 'HEAD');
      git(other, 'push', '-q', 'origin', 'pwm');
      const result = run({
        FAKE_GH_MERGED: JSON.stringify([{ number: 25, mergeCommit: { oid: mergeCommit } }]),
      });
      expectStopped(result, 25, mergeCommit);
    });

    it('probe d: --merge PR reverted on pwm, branch then adds more work that pwm squashed (HEAD not an ancestor)', () => {
      addWork();
      const prHead = headSha();
      git(work, 'push', '-q', 'origin', `${prHead}:refs/pull/25/head`);
      const other = clone('other');
      git(other, 'fetch', '-q', 'origin', 'refs/pull/25/head');
      git(other, 'merge', '-q', '--no-ff', '-m', 'merge PR25', 'FETCH_HEAD');
      const mergeCommit = git(other, 'rev-parse', 'HEAD');
      git(other, 'revert', '--no-edit', '-m', '1', 'HEAD');
      commit(other, 'c.txt', 'c\n', 'squash of C');
      git(other, 'push', '-q', 'origin', 'pwm');
      commit(work, 'c.txt', 'c\n', 'C');
      const result = run({
        FAKE_GH_MERGED: JSON.stringify([{ number: 25, mergeCommit: { oid: mergeCommit } }]),
      });
      expectStopped(result, 25, mergeCommit);
    });

    it('names every merged PR, with "none" for a missing merge commit', () => {
      addWork();
      const result = run({
        FAKE_GH_MERGED: JSON.stringify([
          { number: 25, mergeCommit: { oid: 'abc123' } },
          { number: 26, mergeCommit: null },
        ]),
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('PR #25 (merge commit abc123)');
      expect(result.stderr).toContain('PR #26 (merge commit none)');
      expect(created(result.calls)).toHaveLength(0);
      expect(merged(result.calls)).toHaveLength(0);
    });
  });

  describe('merged-PR lookup that succeeds with unusable output fails closed', () => {
    for (const [label, output] of [
      ['empty output', ''],
      ['non-JSON output', 'not json'],
      ['a JSON object, not an array', '{"number":25}'],
    ] as const) {
      it(`exits 1 with no push, PR or merge on ${label}`, () => {
        addWork();
        const result = run({ FAKE_GH_MERGED: output });
        expect(result.status).toBe(1);
        expect(mergedCalls(result.calls)).toHaveLength(1);
        expect(result.stderr).toContain('gh pr list (merged)');
        expect(originRef()).toBeNull();
        expect(created(result.calls)).toHaveLength(0);
        expect(merged(result.calls)).toHaveLength(0);
      });
    }
  });

  it('publishes a never-merged branch: asks for merged PRs first, then merges bound to the head sha', () => {
    addWork();
    const sha = headSha();
    const result = run({ FAKE_GH_MERGED: '[]' });
    expect(result.status).toBe(0);
    expect(mergedCalls(result.calls)).toHaveLength(1);
    expect(merged(result.calls)).toEqual([
      `pr merge 42 -R JonathanWorks/claude-mem --merge --match-head-commit ${sha}`,
    ]);
  });

  it('publishes when only local pwm (not origin/pwm) already holds the branch', () => {
    addWork();
    git(work, 'branch', '-f', 'pwm', 'HEAD');
    const result = run();
    expect(result.status).toBe(0);
    expect(created(result.calls)).toHaveLength(1);
    expect(merged(result.calls)).toHaveLength(1);
  });

  it('exits 0 with nothing to publish when HEAD is already origin/pwm', () => {
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('nothing to publish');
    expect(result.calls).toHaveLength(0);
  });

  it('exits non-zero when gh pr create fails, with no merge call', () => {
    addWork();
    const result = run({ FAKE_GH_FAIL: 'pr create' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('fake gh: pr create failed');
    expect(merged(result.calls)).toHaveLength(0);
  });

  it('exits non-zero when gh pr create returns no PR number', () => {
    addWork();
    const result = run({ FAKE_GH_CREATE_URL: 'https://example.invalid/not-a-pr' });
    expect(result.status).not.toBe(0);
    expect(merged(result.calls)).toHaveLength(0);
  });

  it('exits non-zero with the gh message when the merge fails', () => {
    addWork();
    const result = run({ FAKE_GH_FAIL: 'pr merge' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('fake gh: pr merge failed');
  });

  it('exits non-zero when gh pr list fails', () => {
    addWork();
    const result = run({ FAKE_GH_FAIL: 'pr list' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('fake gh: pr list failed');
    expect(created(result.calls)).toHaveLength(0);
    expect(merged(result.calls)).toHaveLength(0);
  });

  it('refuses a detached HEAD that carries unpublished work', () => {
    addWork();
    git(work, 'checkout', '-q', '--detach');
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('detached HEAD');
    expect(result.calls).toHaveLength(0);
  });

  it('exits 0 for a detached HEAD already in origin/pwm, so wt remove is not blocked', () => {
    git(work, 'checkout', '-q', '--detach');
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('nothing to publish');
    expect(result.stderr).not.toContain('detached HEAD');
    expect(result.calls).toHaveLength(0);
  });

  it('refuses to publish unpushed local pwm commits into pwm itself', () => {
    git(work, 'checkout', '-q', 'pwm');
    commit(work, 'local.txt', 'local\n', 'unpushed pwm work');
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('refusing to publish pwm into itself');
    expect(result.calls).toHaveLength(0);
  });

  it('exits 0 for a worktree on pwm that matches origin/pwm', () => {
    git(work, 'checkout', '-q', 'pwm');
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('nothing to publish');
    expect(result.stderr).not.toContain('refusing');
    expect(result.calls).toHaveLength(0);
  });


  it('is wired as a single-token script under the main checkout, not a worktree-relative path', () => {
    const toml = Bun.TOML.parse(readFileSync(join(REPO_ROOT, '.config', 'wt.toml'), 'utf8')) as {
      'pre-remove': Record<string, string>;
    };
    const command = toml['pre-remove']['push-and-pr'];
    expect(command).toBe('{{ repo_path }}/scripts/wt-publish-pr.sh');
    // Expand as wt does ({{ repo_path }} = main checkout) and require one token that is the script.
    const expanded = command.replace('{{ repo_path }}', REPO_ROOT);
    expect(expanded).toBe(SCRIPT);
    expect(expanded).not.toMatch(/\s/);
    expect(statSync(expanded).mode & 0o111).not.toBe(0);
    const text = readFileSync(SCRIPT, 'utf8');
    expect(text).toContain('set -euo pipefail');
    expect(text).not.toContain('|| true');
    expect(text).not.toContain('2>/dev/null');
  });
});
