import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log, said, setUpSynced, tearDownSynced, w } from '../../test-support/synced-files.ts';

// Runs real git; the word execFileSync keeps this file in the subprocess project.
const pull = async (): Promise<void> => (await import('./pull.ts')).cmdPull();
const settings = (): string => join(w.home, '.claude', 'settings.json');

/** Make the step that changes files here throw `err`. */
const failWith = (err: Error): void => {
  vi.doMock('./wet-sections.ts', () => ({
    PULL_SUMMARY_HEADER: '',
    buildWetPullSections: () => {
      throw err;
    },
  }));
};

beforeEach(() => {
  setUpSynced();
  mkdirSync(join(w.home, '.claude'));
  process.exitCode = undefined;
});
afterEach(() => {
  vi.doUnmock('./wet-sections.ts');
  process.exitCode = undefined;
  tearDownSynced();
});

describe('a pull that cannot go on says why', () => {
  it.each(['hosts/test-host.json', 'shared/settings.base.json'])(
    'at a damaged %s',
    async (file) => {
      w.upstream({ [file]: '{bad' });
      await pull();
      expect(process.exitCode).toBe(1);
      expect(said()).toContain(`could not read ${join(w.repo, file)}: `);
      expect(said()).toContain('Repair that file, then run `nomad pull` again');
      expect(existsSync(settings())).toBe(false);
    },
  );

  it.each(['hosts/test-host.json', 'shared/settings.base.json'])(
    'at a %s that holds no settings',
    async (file) => {
      for (const text of ['null', '[]', '"s"']) {
        w.upstream({ [file]: text });
        process.exitCode = undefined;
        log.length = 0;
        await pull();
        expect(process.exitCode).toBe(1);
        expect(said()).toContain(`could not read ${join(w.repo, file)}: it must hold settings`);
      }
    },
  );

  it('at a folder that cannot be written', async () => {
    failWith(Object.assign(new Error('EACCES: permission denied\u001b[2K'), { code: 'EACCES' }));
    await pull();
    expect(process.exitCode).toBe(1);
    expect(said()).toContain('could not finish the pull: EACCES: permission denied');
    expect(said()).not.toContain('denied\u001b');
    // The lock is free again.
    vi.doUnmock('./wet-sections.ts');
    vi.resetModules();
    process.exitCode = undefined;
    await pull();
    expect(process.exitCode).toBeUndefined();
    expect(existsSync(settings())).toBe(true);
  });

  it('but leaves a bug to the crash report', async () => {
    failWith(new TypeError('a bug'));
    await expect(pull()).rejects.toThrow(TypeError);
  });
});
