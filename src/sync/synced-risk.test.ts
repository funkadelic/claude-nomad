import { join } from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import { syncedRoot } from './synced-roots.ts';
import type { SyncedState } from './synced-state.ts';

afterEach(() => {
  vi.doUnmock('./synced-files.ts');
  vi.doUnmock('./synced-state.ts');
  vi.resetModules();
});

it.each([
  ['a file below it, in another case', { copy: [join('z', 'sub', 'k.md')] }, true],
  ['a file next to it', { copy: [join('z', 'k.md')] }, false],
  ['the removal of it', { remove: [join('z', 'Sub')] }, true],
])('counts %s that a push has planned', async (_name, planned, risk) => {
  // Only a disk that ignores case has a folder `sub` where the sync repo has the link `Sub`.
  vi.resetModules();
  vi.doMock('./synced-state.ts', () => ({ readSynced: () => ({}) }));
  vi.doMock('./synced-files.ts', () => ({
    planFiles: () => ({ copy: [], remove: [], unchecked: [], ...planned }),
  }));
  const { isAtRisk } = await import('./synced-risk.ts');
  const root = syncedRoot('/h/skills', 'shared/skills', new Set());
  expect(isAtRisk(root, join('z', 'Sub'))).toBe(risk);
});

it('says in a preview that a folder may be at risk when it cannot be read', async () => {
  vi.resetModules();
  const { mayBeAtRisk } = await import('./synced-risk.ts');
  const root = syncedRoot(import.meta.dirname, 'shared/skills', new Set());
  const cannotRead = (): boolean => {
    throw new Error('EACCES');
  };
  const state = { record: undefined } as SyncedState;
  expect(mayBeAtRisk({ ...root, isExcluded: cannotRead }, state, 'z', () => false)).toBe(true);
  expect(mayBeAtRisk(root, state, 'z', () => false)).toBe(false);
});
