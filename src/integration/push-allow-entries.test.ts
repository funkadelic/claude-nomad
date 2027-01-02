import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { EXIT } from '../core/exit-codes.ts';
import { g, gitOut } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  b,
  canPush,
  nomad,
  origin,
  refusePushes,
  SKILLS,
  skillsOf,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { type Host, runNomad } from '../test-support/world.ts';
import { itOffWindows } from '../test-support/windows-repeats.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 90_000 });

// Built here, so that no scanner takes them for real tokens.
const token = (tail: string): string =>
  ['ghp', `aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY${tail}`].join('_');
const ONE = token('2zA4');
const TWO = token('7cQ1');
const THREE = token('5mR8');

const NOTE = `${SKILLS}/note/SKILL.md`;
const ENTRY = `${NOTE}:github-pat:1`;
const BLOCKED = EXIT.LEAK_BLOCKED;

/** Write the skill file of `h`. */
const write = (h: Host, text: string): void => applyFiles(skillsOf(h), { 'note/SKILL.md': text });
const sent = (): string => gitOut(['show', `main:${NOTE}`], origin);
const ignoreOf = (h: Host): string => join(h.repo, '.gitleaksignore');
const entries = (h: Host): string => readFileSync(ignoreOf(h), 'utf8');
/** The entries in origin, with each hash cut to `#`. */
const sentEntries = (): string[] =>
  gitOut(['show', 'main:.gitleaksignore'], origin)
    .replace(/[0-9a-f]{64}/g, '#')
    .split('\n');

/** Push as in a terminal and answer Allow, writing `edit` to the skill file while the menu is open. */
const pushEditing = (h: Host, edit: string): string => {
  const args = [join(skillsOf(h), 'note', 'SKILL.md'), edit].map((s) => JSON.stringify(s));
  const script = `
    import { writeFileSync } from 'node:fs';
    import { Readable } from 'node:stream';
    const answer = async function* () { writeFileSync(${args.join(', ')}); yield 'a\\n'; };
    const stdin = Object.assign(Readable.from(answer()), { isTTY: true });
    Object.defineProperty(process, 'stdin', { value: stdin });
    Object.defineProperty(process.stdout, 'isTTY', { value: true });`;
  const r = runNomad(
    h,
    ['push'],
    ['--import', `data:text/javascript,${encodeURIComponent(script)}`],
  );
  expect(r.status, r.stdout + r.stderr).toBe(EXIT.SUCCESS);
  return r.stdout + r.stderr;
};

describe.skipIf(!canPush)('an Allow covers only the secret it was given for', () => {
  useTwoHosts();

  it('a push that cannot ask prints the command that allows the finding', () => {
    write(a, `t ${ONE}\n`);
    const out = nomad(a, ['push'], BLOCKED);
    expect(out).toContain(`nomad allow "${ENTRY}"`);
    expect(out).not.toContain(ONE);
    nomad(a, ['allow', ENTRY]);
    nomad(a, ['push']);
    expect(sent()).toBe(`t ${ONE}`);
  });

  it('a failed --allow lists every secret again, and prints none of them', () => {
    const other = ['glpat', 'aB3dE5fG7hJ9kL1mN2pQ'].join('-');
    write(a, `t ${ONE} u ${other}\n`);
    const out = nomad(a, ['push', '--allow', 'github-pat'], BLOCKED);
    expect(out).toContain('Finding 2/2');
    expect(out).toContain(`nomad allow "${ENTRY}"`);
    expect(out).toContain('nothing from this run is allowed');
    for (const secret of [ONE, other]) expect(out).not.toContain(secret.slice(6, -6));
    nomad(a, ['allow', ENTRY, `${NOTE}:gitlab-pat:1`]);
    nomad(a, ['push']);
    expect(sent()).toBe(`t ${ONE} u ${other}`);
  });

  describe('another token on the allowed line', () => {
    beforeEach(() => {
      write(a, `t ${ONE}\n`);
      nomad(a, ['push', '--allow', 'github-pat']);
      write(a, `t ${TWO}\n`);
    });

    it('stops a dry run and a push, which change no entry', () => {
      const before = entries(a);
      nomad(a, ['push', '--dry-run'], BLOCKED);
      expect(gitOut(['status', '--porcelain'], a.repo)).toBe('');
      nomad(a, ['push'], BLOCKED);
      expect(sent()).toBe(`t ${ONE}`);
      expect(entries(a)).toBe(before);
    });

    itOffWindows('is replaced by --redact-all, and the allowed one is not', () => {
      write(a, `t ${TWO}\n`);
      nomad(a, ['push', '--redact-all']);
      expect(sent()).toBe('t [REDACTED:github-pat]');
      write(a, `t ${ONE}\nu ${TWO}\n`);
      nomad(a, ['push', '--redact-all']);
      expect(sent()).toBe(`t ${ONE}\nu [REDACTED:github-pat]`);
    });

    itOffWindows('can be allowed too, and then both are', () => {
      nomad(a, ['push', '--allow-all']);
      expect(sent()).toBe(`t ${TWO}`);
      write(a, `t ${ONE}\n`);
      nomad(a, ['push']);
      expect(sent()).toBe(`t ${ONE}`);
      const comment = `# nomad-allow # ${ENTRY}`;
      expect(sentEntries()).toEqual([comment, ENTRY, comment]);
    });
  });

  itOffWindows('asks about a file edited while the menu was open', () => {
    write(a, `t ${ONE}\n`);
    pushEditing(a, `t ${TWO}\n`);
    expect(sent()).toBe(`t ${ONE}`);
    nomad(a, ['push'], BLOCKED);
    expect(sent()).toBe(`t ${ONE}`);
  });

  itOffWindows('asks when one of two secrets on a line is replaced', () => {
    write(a, `t ${ONE} ${TWO}\n`);
    nomad(a, ['push', '--allow-all']);
    write(a, `t ${ONE} ${THREE}\n`);
    nomad(a, ['push'], BLOCKED);
    expect(sent()).toBe(`t ${ONE} ${TWO}`);
  });

  it('asks about a key that ends the file without a line break', () => {
    const key = (body: string): string =>
      `-----BEGIN PRIVATE KEY-----\n${body.repeat(3)}\n-----END PRIVATE KEY-----`;
    write(a, key(ONE.slice(4)));
    nomad(a, ['push', '--allow-all']);
    // The first line changes place in the diff, so gitleaks sees the whole key again.
    applyFiles(skillsOf(a), { 'note/SKILL.md': null });
    nomad(a, ['push']);
    write(a, key(TWO.slice(4)));
    nomad(a, ['push'], BLOCKED);
    write(a, key(ONE.slice(4)));
    nomad(a, ['push']);
  });

  it('is not asked again while a session grows, also in a dry run', () => {
    write(a, `t ${ONE}\n`);
    nomad(a, ['push', '--allow-all']);
    for (const more of ['1\n', '1\n2\n']) {
      write(a, `t ${ONE}\n${more}`);
      nomad(a, ['push', '--dry-run']);
      nomad(a, ['push']);
    }
    expect(sent()).toBe(`t ${ONE}\n1\n2`);
  });

  describe('entries without a hash', () => {
    /** Commit an entry and the line it is for, as an older nomad does. */
    const byOlder = (text: string): void => {
      write(a, text);
      nomad(a, ['push', '--allow-all']);
      writeFileSync(ignoreOf(a), `# mine\r\n\r\n${ENTRY}\r\nabc123:${ENTRY}\r\ngone.md:x:1`);
      g(['commit', '-qam', 'older'], a.repo);
      g(['push', '-q'], a.repo);
    };

    it('count while the line is as it was sent, and the file stays as it is', () => {
      byOlder(`t ${ONE}\n`);
      const before = entries(a);
      write(a, `t ${ONE}\nmore\n`);
      nomad(a, ['push', '--dry-run']);
      nomad(a, ['push']);
      expect(entries(a)).toBe(before);
      write(a, `t ${TWO}\nmore\n`);
      nomad(a, ['push'], BLOCKED);
      nomad(a, ['push', '--allow-all']);
      expect(entries(a).replace(/[0-9a-f]{64}/, '#')).toBe(`${before}\n# nomad-allow # ${ENTRY}\n`);
    });

    itOffWindows('do not cover a line that never was in the sync repo', () => {
      appendFileSync(ignoreOf(a), `${ENTRY}\n`);
      write(a, `t ${ONE}\n`);
      nomad(a, ['push'], BLOCKED);
    });
  });

  describe('nomad allow', () => {
    itOffWindows('covers what the last push asked about, not an edit made since', () => {
      write(a, `t ${ONE}\n`);
      nomad(a, ['push'], BLOCKED);
      const local = `t ${TWO}\n`;
      write(a, local);
      nomad(a, ['push', '--dry-run'], BLOCKED);
      const said = nomad(a, ['allow', ENTRY]);
      expect(said).toContain('allowed: github-pat');
      expect(said).toContain(`file:  ${NOTE}:1`);
      expect(said).toMatch(/value: ghp_\.\.\.2zA4 /);
      expect(said).toContain('the text that the last push scanned');
      expect(said).not.toContain(ONE);
      expect(nomad(a, ['allow', ENTRY])).toContain(`already in .gitleaksignore: ${ENTRY}`);
      nomad(a, ['push'], BLOCKED);
      write(a, `t ${ONE}\n`);
      nomad(a, ['push']);
      expect(sent()).toBe(`t ${ONE}`);
      expect(sentEntries()).toEqual([`# nomad-allow # ${ENTRY}`, ENTRY]);
    });

    itOffWindows(
      'does not cover an edit made since in a file that is in the sync repo itself',
      () => {
        const shared = join(a.repo, 'shared', 'CLAUDE.md');
        writeFileSync(shared, `t ${ONE}\n`);
        nomad(a, ['push'], BLOCKED);
        writeFileSync(shared, `t ${TWO}\n`);
        nomad(a, ['allow', 'shared/CLAUDE.md:github-pat:1']);
        nomad(a, ['push'], BLOCKED);
        writeFileSync(shared, `t ${ONE}\n`);
        nomad(a, ['push']);
      },
    );

    it('covers a file that git calls binary', () => {
      writeFileSync(join(a.repo, 'shared', '.gitattributes'), '*.md binary\n');
      g(['add', '.'], a.repo);
      g(['commit', '-qm', 'attributes'], a.repo);
      g(['push', '-q'], a.repo);
      write(a, `t ${ONE}\n`);
      nomad(a, ['push'], BLOCKED);
      expect(nomad(a, ['allow', ENTRY])).toContain('allowed: github-pat');
      nomad(a, ['push']);
      expect(sent()).toBe(`t ${ONE}`);
    });

    it('covers a file that a git filter changes, unless it was edited since', () => {
      g(['config', 'filter.hide.clean', "sed 's/ghp_/GHX_/'"], a.repo);
      appendFileSync(join(a.repo, '.git', 'info', 'attributes'), '*.md filter=hide\n');
      write(a, `t ${ONE}\n`);
      nomad(a, ['push'], BLOCKED);
      const synced = join(a.repo, NOTE);
      writeFileSync(synced, `t ${TWO}\n`);
      expect(nomad(a, ['allow', ENTRY])).toContain('did not ask about it');
      writeFileSync(synced, `t ${ONE}\n`);
      expect(nomad(a, ['allow', ENTRY])).toContain('allowed: github-pat');
      nomad(a, ['push']);
      write(a, `t ${TWO}\n`);
      nomad(a, ['push'], BLOCKED);
    });

    itOffWindows('writes nothing and says why when the scan cannot run', () => {
      write(a, `t ${ONE}\n`);
      nomad(a, ['push'], BLOCKED);
      writeFileSync(join(a.repo, '.gitleaks.toml'), 'title = \n');
      const said = nomad(a, ['allow', ENTRY], EXIT.GENERIC_FAILURE);
      expect(said).toContain('nothing was allowed');
      expect(said).toContain('scan aborted');
      expect(existsSync(ignoreOf(a))).toBe(false);
    });

    itOffWindows('says so when no push asked about the line', () => {
      write(a, `t ${ONE}\n`);
      expect(nomad(a, ['allow', ENTRY])).toContain(`added ${ENTRY}, but the last push did not ask`);
      nomad(a, ['push'], BLOCKED);
    });
  });

  describe('two machines', () => {
    const other = (h: Host, text: string): void =>
      applyFiles(skillsOf(h), { 'other/SKILL.md': text });

    itOffWindows('share entries, and both ask about a replaced token', () => {
      write(a, `t ${ONE}\n`);
      nomad(a, ['push', '--allow-all']);
      nomad(b, ['pull']);
      other(b, `t ${THREE}\n`);
      nomad(b, ['push', '--allow-all']);
      nomad(a, ['pull']);
      expect(entries(a)).toBe(entries(b));
      write(b, `t ${TWO}\n`);
      nomad(b, ['push'], BLOCKED);
    });

    itOffWindows('keep a refused Allow for the next push', () => {
      write(a, `t ${ONE}\n`);
      const accept = refusePushes();
      expect(runNomad(a, ['push', '--allow-all']).status).not.toBe(EXIT.SUCCESS);
      accept();
      other(b, 'fine\n');
      nomad(b, ['push']);
      write(a, `t ${ONE}\nmore\n`);
      nomad(a, ['push']);
      expect(sent()).toBe(`t ${ONE}\nmore`);
    });
  });

  it('keeps a relative extend path in the gitleaks config of the repo working', () => {
    const rule = (id: string, regex: string): string =>
      `[[rules]]\nid = "${id}"\ndescription = "x"\nregex = '''${regex}'''\n`;
    writeFileSync(join(a.repo, 'base-rules.toml'), rule('own-rule', 'OWNSECRET[0-9]+'));
    writeFileSync(join(a.repo, '.gitleaks.toml'), '[extend]\npath = "base-rules.toml"\n');
    g(['add', '.'], a.repo);
    g(['commit', '-qm', 'rules'], a.repo);
    g(['push', '-q'], a.repo);
    write(a, 'fine\n');
    nomad(a, ['push']);
    write(a, 'OWNSECRET1\n');
    expect(nomad(a, ['push'], BLOCKED)).toContain('own-rule');
  });

  itOffWindows('does not ask about the hash in its own comment', () => {
    const overlay =
      "[[rules]]\nid = 'hex64'\ndescription = 'x'\nregex = '''\\b[0-9a-f]{64}\\b'''\n";
    writeFileSync(join(a.repo, '.gitleaks.overlay.toml'), overlay);
    write(a, `t ${ONE}\n`);
    nomad(a, ['push', '--allow-all']);
    expect(sentEntries()).toEqual([`# nomad-allow # ${ENTRY}`, ENTRY]);
    write(a, `t ${ONE}\n${'ab'.repeat(32)}\n`);
    expect(nomad(a, ['push'], BLOCKED)).toContain('hex64');
  });

  it.runIf(process.platform !== 'win32')('covers files with unusual names', () => {
    const names = [
      'a b/c d.md',
      '-dash.md',
      ':0:x.md',
      'two  spaces.md',
      'end:1',
      'back\\slash.md',
    ];
    const all = (text: string): void =>
      applyFiles(join(skillsOf(a), 'odd'), Object.fromEntries(names.map((n) => [n, text])));
    all(`t ${ONE}\n`);
    nomad(a, ['push', '--allow-all']);
    all(`z\n`);
    nomad(a, ['push']);
    all(`t ${ONE}\n`);
    nomad(a, ['push']);
    all(`t ${TWO}\n`);
    const said = nomad(a, ['push'], BLOCKED);
    for (const name of names) expect(said).toContain(`${SKILLS}/odd/${name}:1`);
  });

  itOffWindows('puts the file back when a push with --allow still finds something', () => {
    write(a, `t ${ONE}\n`);
    const key = `api_key = "${TWO.slice(4)}"`;
    applyFiles(skillsOf(a), { 'other/SKILL.md': key });
    nomad(a, ['push', '--allow', 'github-pat'], BLOCKED);
    expect(existsSync(ignoreOf(a))).toBe(false);
  });

  itOffWindows('covers a file that a git filter changes, once both forms are allowed', () => {
    g(['config', 'filter.strip.clean', 'git stripspace'], a.repo);
    appendFileSync(join(a.repo, '.git', 'info', 'attributes'), '*.md filter=strip\n');
    write(a, `t ${ONE}  \n`);
    nomad(a, ['push', '--allow-all']);
    write(a, `t ${ONE}  \nmore\n`);
    nomad(a, ['push']);
    write(a, `t ${TWO}  \nmore\n`);
    nomad(a, ['push'], BLOCKED);
  });
});
