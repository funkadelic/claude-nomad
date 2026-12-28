import { join } from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import { syncedRoot } from './synced-roots.ts';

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
