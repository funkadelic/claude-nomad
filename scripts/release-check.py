#!/usr/bin/env python3
"""Release check for claude-nomad, on top of the unit and integration tests. Linux and WSL2 only.

  scripts/release-check.py --new <checkout or npm version> [--old <npm version>] [--only real,mixed,fresh] [--keep]

Before a release:  --new <checkout of the release branch>
After publishing:  --new 0.71.2 --only fresh

real   (about 15 minutes) Runs both versions on this machine's own ~/.claude, sync repo and projects, and compares
       exit codes, output, files and time. If the secret scan stops the first push, a later
       `push --allow-all`, only in the copy, makes sure that a complete push is tested too.
mixed  Two simulated machines share a sync repo, one on the old version and one on the new. Then
       the old one is upgraded.
fresh  First sync from `nomad init`, with the installed package and the real secret scanner.

Nothing real is changed: `real` sees the home folder through an overlay whose writes land in the
work folder, everything else is read-only, and nomad has no network. The work folder holds private
data, so it is deleted at the end unless --keep is given.
"""

import argparse
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HOME = Path.home()
REPO = Path(os.environ.get('NOMAD_REPO') or HOME / 'claude-nomad').resolve()
WORK = Path('/var/tmp') / f'nomad-release-{secrets.token_hex(4)}'
TIMEOUT = 900
STARTED = time.time()
problems: list[str] = []
notes: list[str] = []


def problem(text: str) -> None:
    problems.append(text)
    print(f'  PROBLEM {text}', flush=True)


def note(text: str) -> None:
    notes.append(text)
    print(f'  note    {text}', flush=True)


def sh(args, **kw) -> str:
    return subprocess.run([str(a) for a in args], check=True, capture_output=True, text=True, **kw).stdout


# ---------- packages and jails ----------


def install(spec: str, name: str) -> Path:
    """Install a package the way npm does for a user. A folder is packed first."""
    prefix = WORK / 'pkg' / name
    prefix.mkdir(parents=True)
    if Path(spec).is_dir():
        out = sh(['npm', 'pack', '--json', '--pack-destination', prefix], cwd=spec)
        spec = str(prefix / json.loads(out[out.rindex('\n[') + 1 if '\n[' in out else out.index('['):])[0]['filename'])
    else:
        spec = f'claude-nomad@{spec}'
    sh(['npm', 'install', '--no-audit', '--no-fund', '--prefix', prefix, spec])
    return prefix / 'node_modules' / '.bin' / 'nomad'


def clean_env(**extra) -> dict:
    keep = ('PATH', 'LANG', 'LC_ALL', 'USER', 'LOGNAME', 'SHELL', 'NOMAD_HOST')
    env = {k: os.environ[k] for k in keep if k in os.environ}
    # No signing: the key can need an agent, which the jail does not have.
    env |= {'GIT_CONFIG_COUNT': '1', 'GIT_CONFIG_KEY_0': 'commit.gpgsign', 'GIT_CONFIG_VALUE_0': 'false'}
    return env | {'TMPDIR': '/tmp', 'GIT_TERMINAL_PROMPT': '0', 'NO_COLOR': '1'} | {k: str(v) for k, v in extra.items()}


BWRAP = ['bwrap', '--unshare-user', '--unshare-net', '--unshare-pid', '--unshare-ipc', '--die-with-parent',
         '--uid', str(os.getuid()), '--gid', str(os.getgid()), '--ro-bind', '/', '/', '--tmpfs', '/tmp',
         '--dev', '/dev', '--proc', '/proc']


def execute(args, env) -> tuple[int, str, float]:
    start = time.monotonic()
    try:
        p = subprocess.run([str(a) for a in args], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.STDOUT, timeout=TIMEOUT)
        code, out = p.returncode, p.stdout.decode(errors='replace')
    except subprocess.TimeoutExpired as e:
        code, out = 124, (e.stdout or b'').decode(errors='replace') + '\n[timed out]'
    return code, out, time.monotonic() - start


def in_overlay(base: Path, args) -> tuple[int, str, float]:
    """Run in a jail where the home folder is the real one, with all writes going to base/upper."""
    script = ('set -e; H=$1 U=$2 W=$3; shift 3; '
              'mount -t overlay overlay -o "lowerdir=$H,upperdir=$U,workdir=$W,userxattr" "$H"; exec "$@"')
    jail = [*BWRAP, '--bind', HOME, HOME, '--bind', base, base, '--chdir', HOME, '--', *args]
    return execute(['unshare', '-Urm', 'bash', '-c', script, '_', HOME, base / 'upper', base / 'work', *jail],
                   clean_env(HOME=HOME, NOMAD_REPO=REPO))


def in_machine(home: Path, host: str, args) -> tuple[int, str, float]:
    """Run as a simulated machine. Only the work folder can be written."""
    env = clean_env(HOME=home, NOMAD_HOST=host, NOMAD_REPO=home / 'claude-nomad', GIT_CONFIG_GLOBAL='/dev/null',
                    GIT_CONFIG_SYSTEM='/dev/null', GIT_AUTHOR_NAME='t', GIT_AUTHOR_EMAIL='t@example.invalid',
                    GIT_COMMITTER_NAME='t', GIT_COMMITTER_EMAIL='t@example.invalid')
    return execute([*BWRAP, '--bind', WORK / 'sim', WORK / 'sim', '--chdir', home, '--', *args], env)


# ---------- real: both versions on a view of this machine ----------

STEPS = [['--version'], ['doctor', '--all'], ['diff'], ['pull', '--dry-run'], ['push', '--dry-run'], ['push'],
         ['pull'], ['push', '--allow-all'], ['pull'], ['sync', '--all'], ['sync', '--all'], ['push', '--full-scan', '--dry-run'], ['doctor']]


def normal(text: str) -> list[str]:
    """Output without what differs between any two runs."""
    text = re.sub(r'\x1b\[[0-9;?]*[A-Za-z]', '', text)
    text = re.sub(r'\d{8}-\d{6}[-\w]*|\d{4}-\d\d-\d\dT[\d:.Z-]+', '<time>', text)
    text = re.sub(r'\b[0-9a-f]{7,40}\b', '<sha>', text)
    text = re.sub(r'\b\d+(\.\d+)?\s?(ms|s|MB|KB|GB|kB|bytes)\b', '<n>', text)
    text = re.sub(r'v?\d+\.\d+\.\d+', '<version>', text).replace('\r', '\n')
    return [line.rstrip() for line in text.split('\n') if line.strip()]


# The sync repo's folder, relative to the home folder.
IN_HOME = os.path.relpath(REPO, HOME) + '/'


def digest(path: Path) -> str:
    if path.is_symlink():
        return 'link:' + os.readlink(path)
    if path.name == '.gitleaksignore':
        # The scanner lists its findings in another order each time.
        return hashlib.sha256('\n'.join(sorted(path.read_text().splitlines())).encode()).hexdigest()
    h = hashlib.sha256()
    with path.open('rb') as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def is_whiteout(st: os.stat_result) -> bool:
    return stat.S_ISCHR(st.st_mode) and st.st_rdev == 0


def origin_of(rel: str) -> Path:
    """Where a file of the home folder was before the run."""
    return (WORK / 'before' if Path(rel).parts[0] == '.claude' else HOME) / rel


def files_below(top: Path) -> list[Path]:
    """All files and links in a folder, also links to folders. Nothing if it is no real folder."""
    if top.is_symlink():
        return []
    return [Path(root) / name for root, dirs, files in os.walk(top)
            for name in files + [d for d in dirs if os.path.islink(os.path.join(root, d))]]


def is_opaque(path: Path) -> bool:
    """Whether a folder in the overlay hides the one below it, as after a delete and a new mkdir."""
    try:
        return os.getxattr(path, 'user.overlay.opaque', follow_symlinks=False) == b'y'
    except OSError:
        return False


def same_as_before(rel: str, value: str) -> bool:
    path = origin_of(rel)
    return value != 'gone' and os.path.lexists(path) and not path.is_dir() and digest(path) == value


def written(upper: Path) -> dict[str, str]:
    """What a run changed in the home folder: digest by path, or `gone`."""
    found = {}
    for path in files_below(upper):
        rel = str(path.relative_to(upper))
        # A deleted or replaced folder shows up as one entry, without its files.
        for below in files_below(origin_of(rel)):
            found[str(Path(rel) / below.relative_to(origin_of(rel)))] = 'gone'
        st = path.lstat()
        if is_whiteout(st):
            if origin_of(rel).is_symlink() or not origin_of(rel).is_dir():
                found[rel] = 'gone'
        elif stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode):
            found[rel] = digest(path)
    # ~/.claude is a full copy and opaque, so this covers its deleted files too.
    for root, dirs, _ in os.walk(upper):
        for folder in (Path(root) / d for d in dirs):
            if folder.is_symlink() or not is_opaque(folder):
                continue
            rel = folder.relative_to(upper)
            for below in files_below(origin_of(str(rel))):
                inner = rel / below.relative_to(origin_of(str(rel)))
                if not os.path.lexists(upper / inner):
                    found[str(inner)] = 'gone'
    # Written again with the same content is no change.
    return {k: v for k, v in found.items() if not same_as_before(k, v)}


def real_run(name: str, bin_: Path, master: Path) -> dict:
    base = WORK / 'real' / name
    for d in ('upper', 'work'):
        (base / d).mkdir(parents=True)
    # Its own copy, which hides the real folder. A file that grows below an overlay, such as the
    # transcript of an open session, makes copies in the overlay hang.
    sh(['cp', '-a', WORK / 'before' / '.claude', base / 'upper' / '.claude'])
    os.setxattr(base / 'upper' / '.claude', 'user.overlay.opaque', b'y')
    sh(['git', 'clone', '-q', '--bare', master, base / 'origin.git'])
    code, out, _ = in_overlay(base, ['git', '-C', REPO, 'remote', 'set-url', 'origin', base / 'origin.git'])
    if code != 0:
        raise SystemExit(f'could not set up the overlay: {out}')
    steps = []
    for i, args in enumerate(STEPS):
        code, out, took = in_overlay(base, [bin_, *args])
        (base / f'{i:02}-{args[0].strip("-")}.txt').write_text(out)
        steps.append((code, out, took))
    listed = sh(['git', '-C', base / 'origin.git', 'ls-tree', '-r', 'main']).splitlines()
    tree = [line for line in listed if not line.endswith('\t.gitleaksignore')]
    return {'steps': steps, 'tree': tree, 'files': written(base / 'upper'), 'base': base}


def check_kept(name: str, run: dict) -> None:
    """Each real file that a run replaced or removed must be in its backup folder or the sync repo."""
    upper = run['base'] / 'upper'
    backups = set()
    for path, h in run['files'].items():
        if path.startswith('.cache/claude-nomad/backup/') or path.startswith(IN_HOME + 'shared/'):
            backups.add(h)
    lost, changed = [], 0
    for rel, h in run['files'].items():
        path = origin_of(rel)
        if rel.startswith(('.cache/', IN_HOME)) or not os.path.lexists(path) or path.is_dir():
            continue
        if path.lstat().st_mtime > STARTED:
            continue  # someone edited the real file during the run
        before = digest(path)
        if before == h:
            continue
        changed += 1
        if before.startswith('link:') or before in backups:
            continue
        blob = sh(['git', 'hash-object', '--no-filters', path]).strip()
        known = subprocess.run(['git', '-C', run['base'] / 'origin.git', 'cat-file', '-e', blob], capture_output=True)
        if known.returncode != 0:
            lost.append(rel)
    print(f'  {name}: {changed} existing files replaced or removed outside the sync repo, {len(lost)} without a copy')
    run['lost'] = lost


def real(old: Path, new: Path) -> None:
    print('\n== real: both versions on a view of this machine', flush=True)
    repo = REPO
    if HOME not in repo.parents:
        raise SystemExit(f'the sync repo {repo} is outside the home folder, which the overlay does not cover')
    master = WORK / 'master.git'
    sh(['git', 'clone', '-q', '--bare', '--no-hardlinks', repo, master])
    url = sh(['git', '-C', repo, 'remote', 'get-url', 'origin']).strip()
    fetched = subprocess.run(['git', '-C', master, 'fetch', '-q', url, '+main:main'], capture_output=True, text=True)
    if fetched.returncode != 0:
        note('could not read the newest state from the remote, used the local one')
    before = sh(['git', '-C', repo, 'status', '--porcelain=v2', '--branch'])
    (WORK / 'before').mkdir()
    # Sockets and files that vanish while it runs do not matter.
    subprocess.run(['cp', '-a', HOME / '.claude', WORK / 'before' / '.claude'], capture_output=True)
    with ThreadPoolExecutor(2) as pool:
        a, b = pool.map(lambda x: real_run(*x, master), [('old', old), ('new', new)])
    if sh(['git', '-C', repo, 'status', '--porcelain=v2', '--branch']) != before:
        problem('the real sync repo changed during the run')
    print(f'  {"command":<28}{"exit old/new":<14}{"seconds old/new":<18}output')
    for args, x, y in zip(STEPS, a['steps'], b['steps']):
        cmd = ' '.join(args)
        gone, more = set(normal(x[1])) - set(normal(y[1])), set(normal(y[1])) - set(normal(x[1]))
        same = 'same' if not gone and not more else f'{len(gone)} lines only in old, {len(more)} only in new'
        print(f'  {cmd:<28}{f"{x[0]}/{y[0]}":<14}{f"{x[2]:.1f}/{y[2]:.1f}":<18}{same}')
        if 124 in (x[0], y[0]):
            problem(f'nomad {cmd}: not done after {TIMEOUT} s')
        if x[0] != y[0]:
            problem(f'nomad {cmd}: exit {x[0]} before, {y[0]} now')
        if args == ['push', '--allow-all'] and y[0] != 0:
            problem(f'nomad {cmd}: exit {y[0]}, so no complete push was tested')
        if 'crash report' in y[1] or 'unexpected error' in y[1]:
            problem(f'nomad {cmd}: crash')
        if y[2] > 2 * x[2] + 2:
            problem(f'nomad {cmd}: {y[2]:.0f} s, was {x[2]:.0f} s')
        for line in sorted(gone)[:6]:
            print(f'      - {line[:170]}')
        for line in sorted(more)[:6]:
            print(f'      + {line[:170]}')
    for name, run in (('old', a), ('new', b)):
        check_kept(name, run)
    for rel in sorted(set(b['lost']) - set(a['lost']))[:10]:
        problem(f'replaced or removed without a copy, only by the new version: {rel}')
    for rel in sorted(set(a['lost']) & set(b['lost']))[:10]:
        note(f'replaced or removed without a copy by both: {rel}')
    back = [k for k, v in b['files'].items() if not k.startswith(('.cache/', IN_HOME)) and v != 'gone'
            and not os.path.lexists(origin_of(k))]
    print(f'  files that are not here now and that the new version put here: {len(back)}')
    skip = ('.cache/', IN_HOME + '.git/')
    x, y = ({k: v for k, v in r['files'].items() if not k.startswith(skip)} for r in (a, b))
    differ = sorted(k for k in x.keys() | y.keys() if x.get(k) != y.get(k))
    print(f'  files that end up different between the versions: {len(differ)}; same content on the remote: {a["tree"] == b["tree"]}')
    for rel in differ[:15]:
        print(f'      {rel[:170]}  old={str(x.get(rel))[:12]} new={str(y.get(rel))[:12]}')
    if differ or a['tree'] != b['tree']:
        note('the versions end with different files, see above')


# ---------- mixed and fresh: simulated machines ----------


class Machine:
    def __init__(self, sim: Path, host: str, bin_: Path, project: str):
        self.home, self.host, self.bin = sim / host, host, bin_
        self.repo = self.home / 'claude-nomad'
        self.project = self.home / project
        self.sessions = self.home / '.claude' / 'projects' / re.sub(r'[^A-Za-z0-9-]', '-', str(self.project))
        (self.home / '.claude').mkdir(parents=True)
        self.project.mkdir(parents=True)

    def nomad(self, *args, expect=0) -> str:
        code, out, _ = in_machine(self.home, self.host, [self.bin, *args])
        if code != expect:
            tail = ' | '.join(normal(out)[-6:])[:700]
            problem(f'{self.host}: nomad {" ".join(args)[:60]}: exit {code}, expected {expect}: {tail}')
        return out

    def write(self, rel: str, text: str) -> None:
        path = self.path(rel)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def path(self, rel: str) -> Path:
        top, _, rest = rel.partition(':')
        return {'session': self.sessions, 'skill': self.home / '.claude' / 'skills', 'project': self.project}[top] / rest


SHARED = ['session:memory/shared.md', 'skill:demo/SKILL.md', 'project:.planning/NOTE.md', 'project:.claude/commands/x.md']


def make_pair(name: str, bin_a: Path, bin_b: Path) -> tuple[Machine, Machine, Path]:
    sim = WORK / 'sim' / name
    a, b = Machine(sim, 'host-a', bin_a, 'app'), Machine(sim, 'host-b', bin_b, 'code/app')
    origin = sim / 'origin.git'
    sh(['git', 'init', '-q', '--bare', '-b', 'main', origin])
    a.nomad('init', '--remote', origin, '--keep-actions')
    file = a.repo / 'path-map.json'
    path_map = json.loads(file.read_text())
    path_map['projects'] = {'app': {m.host: str(m.project) for m in (a, b)}}
    path_map['extras'] = {'app': ['.planning', '.claude']}
    file.write_text(json.dumps(path_map, indent=2) + '\n')
    a.write('session:memory/.gitignore', 'private-*.md\n')
    for rel in SHARED:
        a.write(rel, 'start\n')
    a.nomad('push')
    sh(['git', 'clone', '-q', '-b', 'main', origin, b.repo])
    b.nomad('pull')
    return a, b, origin


def blobs(origin: Path) -> str:
    return sh(['git', '-C', origin, 'log', '--all', '-p', '--text', '--format=%H'])


def rounds(a: Machine, b: Machine, origin: Path, first: int, count: int, new_bin: Path) -> None:
    """The machines take turns: get the newest state, change everything, push. The other one pulls."""
    for i in range(first, first + count):
        me, other = (a, b) if i % 2 else (b, a)
        where = f'{origin.parent.name}, round {i}'
        for m in (a, b):
            m.write(f'session:memory/private-{m.host}.md', f'PRIVATE-{m.host} {i}\n')
        me.nomad('sync')
        for m in (a, b):
            m.write(f'session:{m.host}-{i}.jsonl', json.dumps({'type': 'user', 'text': f'{m.host} {i}'}) + '\n')
        for rel in SHARED:
            me.write(rel, f'{me.host} round {i}\n')
        me.nomad('push')
        other.nomad('sync')
        me.nomad('pull')
        for rel in [*SHARED, f'session:{a.host}-{i}.jsonl', f'session:{b.host}-{i}.jsonl']:
            texts = [m.path(rel).read_text() if m.path(rel).exists() else None for m in (a, b)]
            if texts[0] != texts[1] or texts[0] is None or (rel in SHARED and me.host not in texts[0]):
                problem(f'{where}: {rel} differs or is missing: {texts}')
        for m in (a, b):
            path = m.path(f'session:memory/private-{m.host}.md')
            text = path.read_text() if path.exists() else None
            if text != f'PRIVATE-{m.host} {i}\n':
                say = problem if m.bin == new_bin else note
                say(f'{where}: edit of a private memory file on {m.host} was undone ({"new" if m.bin == new_bin else "old"} version): {text!r}')
    if 'PRIVATE-' in blobs(origin):
        problem(f'{origin.parent.name}: a private file was sent')


def mixed(old: Path, new: Path) -> None:
    for name, bins in (('old-a', (old, new)), ('old-b', (new, old))):
        print(f'\n== mixed: {name.replace("-", " version on ")}, the other one on the new version', flush=True)
        a, b, origin = make_pair(name, *bins)
        rounds(a, b, origin, 1, 4, new)
        a.bin = b.bin = new
        rounds(a, b, origin, 5, 2, new)
        print('  6 rounds done, the last 2 after the upgrade')


def fresh(new: Path) -> None:
    print('\n== fresh: first sync with the installed package and the real scanner', flush=True)
    a, b, origin = make_pair('fresh', new, new)
    rounds(a, b, origin, 1, 2, new)
    token = 'ghp_' + ''.join(secrets.choice('abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789') for _ in range(36))
    a.write('session:memory/leak.md', f'token {token}\n')
    a.nomad('push', '--dry-run', expect=5)
    a.nomad('push', expect=5)
    if token in blobs(origin):
        problem('fresh: a secret was sent')
    a.write('session:memory/leak.md', 'token removed\n')
    a.nomad('sync')
    b.nomad('pull')
    if b.path('session:memory/leak.md').read_text() != 'token removed\n' or token in blobs(origin):
        problem('fresh: the corrected file did not arrive, or the secret did')
    a.nomad('doctor')
    a.nomad('eject', '--dry-run')
    a.nomad('clean', '--backups', '--dry-run')
    print('  done')


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--new', required=True)
    parser.add_argument('--old', help='default: the newest version on npm')
    parser.add_argument('--only', default='real,mixed,fresh')
    parser.add_argument('--keep', action='store_true', help='keep the work folder, which holds private data')
    opts = parser.parse_args()
    only = opts.only.split(',')
    if unknown := set(only) - {'real', 'mixed', 'fresh'}:
        parser.error(f'--only: unknown part {", ".join(sorted(unknown))}')
    for tool in ('bwrap', 'unshare', 'git', 'gitleaks', 'npm'):
        if shutil.which(tool) is None:
            sys.exit(f'{tool} is missing')
    WORK.mkdir(mode=0o700)
    start = time.monotonic()
    try:
        (WORK / 'sim').mkdir()
        new = install(opts.new, 'new')
        old = None
        if {'real', 'mixed'} & set(only):
            old = install(opts.old or sh(['npm', 'view', 'claude-nomad', 'version']).strip(), 'old')
        for name, bin_ in (('old', old), ('new', new)):
            if bin_:
                print(f'{name}: {sh([bin_, "--version"]).strip()}', flush=True)
        if 'fresh' in only:
            fresh(new)
        if 'mixed' in only:
            mixed(old, new)
        if 'real' in only:
            real(old, new)
    finally:
        if opts.keep:
            print(f'\nkept, holds private data: {WORK}')
        else:
            # The overlay leaves a folder without any permission bits.
            subprocess.run(['chmod', '-R', 'u+rwX', str(WORK)], capture_output=True)
            shutil.rmtree(WORK, ignore_errors=True)
            if WORK.exists():
                print(f'\ncould not delete all of {WORK}, which holds private data')
    print(f'\n{len(problems)} problems, {len(notes)} notes, {time.monotonic() - start:.0f} s')
    for text in problems:
        print(f'PROBLEM {text}')
    sys.exit(1 if problems else 0)


if __name__ == '__main__':
    main()
