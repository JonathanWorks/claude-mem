import { describe, expect, it } from 'bun:test';
import {
  MY_WORK_INSTALL_COMMAND,
  WINDOWS_COMMAND_LINE_CHARACTER_LIMIT,
  commandLineLength,
  ensureMyWorkDependencies,
  filesForLane,
  myWorkInstallNeeded,
  runTestFilesInBatches,
  splitTestFilesIntoCommandLineBatches,
} from '../../scripts/test-lanes';

describe('test-lanes command-line batching', () => {
  const commandPrefix = [process.execPath, 'test', '--timeout', '20000'];

  it('includes the My Work store in the root CI test lane', () => {
    expect(filesForLane('fast')).toContain('src/ui/my-work/src/store/store.test.ts');
  });

  it('splits the real fast lane into batches that each fit a Windows command line, in order', () => {
    const fastLaneFiles = filesForLane('fast').map(path => `./${path}`);
    // Guard the premise: one command line for the whole lane would be over the limit.
    expect(commandLineLength([...commandPrefix, ...fastLaneFiles])).toBeGreaterThan(WINDOWS_COMMAND_LINE_CHARACTER_LIMIT);

    const batches = splitTestFilesIntoCommandLineBatches(commandPrefix, fastLaneFiles);

    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      expect(batch.length).toBeGreaterThan(0);
      expect(commandLineLength([...commandPrefix, ...batch])).toBeLessThanOrEqual(WINDOWS_COMMAND_LINE_CHARACTER_LIMIT);
    }
    expect(batches.flat()).toEqual(fastLaneFiles);
  });

  it('keeps a short lane in one batch', () => {
    expect(splitTestFilesIntoCommandLineBatches(commandPrefix, ['./tests/a.test.ts', './tests/b.test.ts']))
      .toEqual([['./tests/a.test.ts', './tests/b.test.ts']]);
  });

  it('throws when a single path cannot fit on one command line', () => {
    const tooLongPath = `./tests/${'x'.repeat(WINDOWS_COMMAND_LINE_CHARACTER_LIMIT)}.test.ts`;
    expect(() => splitTestFilesIntoCommandLineBatches(commandPrefix, [tooLongPath])).toThrow(/command line/);
  });

  it('refuses an empty lane, because `bun test` with no paths runs every test', () => {
    expect(() => splitTestFilesIntoCommandLineBatches(commandPrefix, [])).toThrow(/no test files/);
  });

  it('runs every batch and fails when any batch fails', async () => {
    const ranBatches: string[][] = [];
    const exitCode = await runTestFilesInBatches([['./a'], ['./b'], ['./c']], async batch => {
      ranBatches.push(batch);
      return batch[0] === './b' ? 1 : 0;
    });
    expect(ranBatches).toEqual([['./a'], ['./b'], ['./c']]);
    expect(exitCode).toBe(1);
  });

  it('passes when every batch passes', async () => {
    expect(await runTestFilesInBatches([['./a'], ['./b']], async () => 0)).toBe(0);
  });
});

describe('test-lanes My Work dependency preflight', () => {
  const myWorkFile = 'src/ui/my-work/src/store/store.test.ts';
  const rootFile = 'tests/scripts/test-lanes.test.ts';

  it('needs an install only when the lane has My Work files and node_modules is missing', () => {
    expect(myWorkInstallNeeded([rootFile, myWorkFile], false)).toBe(true);
    expect(myWorkInstallNeeded([rootFile, myWorkFile], true)).toBe(false);
    expect(myWorkInstallNeeded([rootFile], false)).toBe(false);
  });

  it('the real fast lane has My Work files and the integration lane has none', () => {
    expect(myWorkInstallNeeded(filesForLane('fast'), false)).toBe(true);
    expect(myWorkInstallNeeded(filesForLane('integration'), false)).toBe(false);
  });

  it('runs the locked install exactly once when the dependencies are missing', async () => {
    const installs: string[][] = [];
    const exitCode = await ensureMyWorkDependencies([myWorkFile], {
      myWorkNodeModulesExists: false,
      install: async command => { installs.push(command); return 0; },
    });
    expect(exitCode).toBe(0);
    expect(installs).toEqual([MY_WORK_INSTALL_COMMAND]);
    expect(MY_WORK_INSTALL_COMMAND.slice(0, 2)).toEqual(['npm', 'ci']);
  });

  it('does not install when node_modules exists or the lane has no My Work files', async () => {
    const install = async () => { throw new Error('install must not run'); };
    expect(await ensureMyWorkDependencies([myWorkFile], { myWorkNodeModulesExists: true, install })).toBe(0);
    expect(await ensureMyWorkDependencies([rootFile], { myWorkNodeModulesExists: false, install })).toBe(0);
  });

  it('stops the lane with the install exit code when the install fails', async () => {
    expect(await ensureMyWorkDependencies([myWorkFile], { myWorkNodeModulesExists: false, install: async () => 7 })).toBe(7);
  });

  it('stops the lane when the install command cannot be started', async () => {
    const exitCode = await ensureMyWorkDependencies([myWorkFile], {
      myWorkNodeModulesExists: false,
      install: async () => { throw new Error('npm: not found'); },
    });
    expect(exitCode).toBe(1);
  });
});
