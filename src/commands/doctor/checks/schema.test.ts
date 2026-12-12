import type * as cpModule from 'node:child_process';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MIN_DOCS_KEYS } from '../../../core/settings-docs.ts';
import { failGlyph, infoGlyph, okGlyph, warnGlyph } from '../../../render/color.ts';
import { type Env, makeDoctorEnv, restoreEnv } from './test-helpers.ts';

/** Fetcher behaviors `mockCurlSchema` can simulate. */
type SchemaResponse =
  | { kind: 'json'; keys: string[]; docsKeys?: string[]; thinDocs?: boolean; docsOffline?: boolean }
  | { kind: 'no-properties' }
  | { kind: 'garbage' }
  | { kind: 'throw' };

/**
 * Settings docs body for a `json` response: an index table of `MIN_DOCS_KEYS`
 * filler rows (5 when `thinDocs`) plus `docsKeys`. Throws when `docsOffline`.
 *
 * @param response The `json` fetcher behavior.
 * @param bin The fetcher binary, named in the offline error.
 */
function docsBody(response: Extract<SchemaResponse, { kind: 'json' }>, bin: string): Buffer {
  if (response.docsOffline === true) throw new Error(`${bin} mocked docs offline`);
  const n = response.thinDocs === true ? 5 : MIN_DOCS_KEYS;
  const names = [
    ...Array.from({ length: n }, (_, i) => `filler${i}`),
    ...(response.docsKeys ?? []),
  ];
  const table = names.map((k) => `| [\`${k}\`](#${k}) | x | y | Any file |`);
  return Buffer.from(['## Settings index', ...table].join('\n'));
}

/**
 * Deterministic fetcher mock for the settings-schema fetch inside
 * `commands/doctor/checks/schema.ts`. Intercepts both `curl` (primary) and
 * `wget` (fallback) so curl-throws cases never reach a real binary.
 * `json` returns a schema whose `properties` holds the given keys;
 * `no-properties` returns valid JSON lacking a properties object; `garbage`
 * returns non-JSON; `throw` simulates both binaries missing/offline. The
 * settings docs URL gets a full index table plus `docsKeys`, or a table under
 * the parse floor when `thinDocs` is set, or fails on both binaries when
 * `docsOffline` is set.
 * All other execFileSync calls fall through.
 *
 * @param response The HTTP fetcher behavior to simulate.
 */
function mockCurlSchema(response: SchemaResponse): void {
  vi.doMock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof cpModule>();
    return {
      ...actual,
      execFileSync: vi.fn(
        (
          bin: string,
          args: readonly string[],
          opts?: Parameters<typeof cpModule.execFileSync>[2],
        ) => {
          // Intercept curl (primary) and wget (fallback) to keep the mock
          // deterministic regardless of which binary fetchUrl tries.
          if (bin === 'curl' || bin === 'wget') {
            if (response.kind === 'throw') throw new Error(`${bin} mocked offline`);
            if (response.kind === 'json' && args.some((arg) => arg.includes('settings-reference')))
              return docsBody(response, bin);
            if (bin === 'wget') {
              // wget is only reached if curl threw; in non-throw cases curl
              // returns first and wget is never invoked.
              /* c8 ignore start */
              throw new Error(`wget fallback unexpectedly reached in non-throw case`);
              /* c8 ignore stop */
            }
            if (response.kind === 'garbage') return Buffer.from('not-json');
            if (response.kind === 'no-properties')
              return Buffer.from(JSON.stringify({ title: 'x' }));
            const properties = Object.fromEntries(response.keys.map((k) => [k, {}]));
            return Buffer.from(JSON.stringify({ properties }));
          }
          return actual.execFileSync(bin, args, opts);
        },
      ),
    };
  });
}

/** Build a Schema-scan section, run the reporter through a fresh module graph, and return its items joined. */
async function runCheckSchema(): Promise<string> {
  vi.resetModules();
  const { section } = await import('../format.ts');
  const { reportCheckSchema } = await import('./schema.ts');
  const sec = section('Schema scan');
  reportCheckSchema(sec);
  return sec.items.join('\n');
}

describe('nomad doctor --check-schema', () => {
  let originalHome: string | undefined;
  let originalNomadHost: string | undefined;
  let originalNoColor: string | undefined;
  let env: Env;

  beforeEach(() => {
    originalHome = process.env.HOME;
    originalNomadHost = process.env.NOMAD_HOST;
    originalNoColor = process.env.NO_COLOR;
    process.env.NO_COLOR = '1';
    process.exitCode = 0;
    env = makeDoctorEnv({ host: 'test-host' });
  });

  afterEach(() => {
    process.exitCode = 0;
    vi.restoreAllMocks();
    vi.doUnmock('node:child_process');
    restoreEnv('HOME', originalHome);
    restoreEnv('NOMAD_HOST', originalNomadHost);
    restoreEnv('NO_COLOR', originalNoColor);
    rmSync(env.testHome, { recursive: true, force: true });
  });

  function writeSettings(obj: Record<string, unknown>): void {
    writeFileSync(join(env.testHome, '.claude', 'settings.json'), JSON.stringify(obj) + '\n');
  }

  it('emits an info line when there is no settings.json', async () => {
    const out = await runCheckSchema();
    expect(out).toContain(`${infoGlyph} no ~/.claude/settings.json to check`);
  });

  it('records a FAIL on malformed settings.json', async () => {
    writeFileSync(join(env.testHome, '.claude', 'settings.json'), '{ not json');
    const out = await runCheckSchema();
    expect(out).toContain(`${failGlyph}`);
    expect(out).toContain('malformed JSON');
  });

  it('skips with a WARN when the schema cannot be fetched (offline)', async () => {
    writeSettings({ model: 'sonnet' });
    mockCurlSchema({ kind: 'throw' });
    const out = await runCheckSchema();
    expect(out).toContain(`${warnGlyph} schema check skipped`);
  });

  it('skips with a WARN when the schema response has no properties object', async () => {
    writeSettings({ model: 'sonnet' });
    mockCurlSchema({ kind: 'no-properties' });
    const out = await runCheckSchema();
    expect(out).toContain(`${warnGlyph} schema check skipped`);
  });

  it('skips with a WARN when the schema payload is not JSON', async () => {
    writeSettings({ model: 'sonnet' });
    mockCurlSchema({ kind: 'garbage' });
    const out = await runCheckSchema();
    expect(out).toContain(`${warnGlyph} schema check skipped`);
  });

  it('falls back to the schema alone when the settings docs are unreachable', async () => {
    writeSettings({ model: 'sonnet', idleCompaction: true });
    mockCurlSchema({
      kind: 'json',
      keys: ['model'],
      docsKeys: ['idleCompaction'],
      docsOffline: true,
    });
    const out = await runCheckSchema();
    expect(out).toContain(`${infoGlyph} settings docs unreachable or unparseable`);
    expect(out).not.toContain('schema check skipped');
    expect(out).toContain(
      `${warnGlyph} settings.json keys absent from the published schema (APP_ONLY_KEYS candidates)`,
    );
    expect(out).toContain('idleCompaction');
  });

  it('falls back to the schema alone when the settings docs no longer parse', async () => {
    writeSettings({ model: 'sonnet' });
    mockCurlSchema({ kind: 'json', keys: ['model'], thinDocs: true });
    const out = await runCheckSchema();
    expect(out).toContain(`${infoGlyph} settings docs unreachable or unparseable`);
    expect(out).toContain(`${okGlyph} settings.json keys all documented in the published schema`);
    expect(out).not.toContain('or settings docs');
  });

  it('emits OK when every settings key is in the schema or the docs', async () => {
    writeSettings({ model: 'sonnet', env: {}, idleCompaction: true });
    mockCurlSchema({
      kind: 'json',
      keys: ['model', 'env', 'permissions'],
      docsKeys: ['idleCompaction'],
    });
    const out = await runCheckSchema();
    expect(out).toContain(
      `${okGlyph} settings.json keys all documented in the published schema or settings docs`,
    );
  });

  it('WARNs and names keys absent from both the schema and the docs', async () => {
    writeSettings({ model: 'sonnet', inputNeededNotifEnabled: true });
    mockCurlSchema({ kind: 'json', keys: ['model', 'env'] });
    const out = await runCheckSchema();
    expect(out).toContain(
      `${warnGlyph} settings.json keys absent from the published schema and settings docs`,
    );
    expect(out).toContain('inputNeededNotifEnabled');
    expect(out).not.toContain('model,');
  });
});
