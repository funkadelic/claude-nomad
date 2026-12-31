# Contributing to claude-nomad

Thanks for your interest in improving claude-nomad. It is a small TypeScript CLI, and the
contributor workflow is deliberately lightweight: clone, install, make a change behind the five
gates, and open a pull request. The machine-enforced configs (linked throughout) are the source of
truth, so this guide stays short and points at them rather than restating values that could drift.

## Table of contents

- [Development setup](#development-setup)
- [Slow tests and CI shards](#slow-tests-and-ci-shards)
- [Dependency management](#dependency-management)
- [Mutation testing](#mutation-testing)
- [Branch naming](#branch-naming)
- [Commit messages](#commit-messages)
- [Pull requests](#pull-requests)
- [Releases](#releases)

## Development setup

Node is pinned via the `engines` field in [`package.json`](package.json); use that version or newer.

```bash
git clone git@github.com:funkadelic/claude-nomad.git
cd claude-nomad
npm ci
```

`npm ci` runs the `prepare` script, which initializes husky so the git hooks are active on a fresh
clone. Two hooks then fire automatically on `git commit`:

- [`.husky/pre-commit`](.husky/pre-commit) runs `lint-staged`: eslint and prettier on staged `*.ts`,
  markdownlint and prettier on staged `*.md`, and prettier on staged JSON/JS.
- [`.husky/commit-msg`](.husky/commit-msg) runs commitlint against the commit message.

Before opening a PR, run the five gates locally:

```bash
npm run format
npm run lint
npm run typecheck
npm run test
npm run lint:md
```

Optionally, `npm run lint:prose` runs [Vale](https://vale.sh/) over the top-level docs and the docs
site to flag common LLM writing tics. It is not part of CI or `npm run check`, so you do not need
Vale installed to contribute. The `Slop.*` rules only report. The rules in `.vale/Repo/` exit 1,
because those are mechanical: no em-dashes, no doubled words, and no hyphen after an adverb ending
in `-ly`. `.vale/Slop/` is vendored unmodified from
[vale-llm-slop](https://github.com/Syntaf/vale-llm-slop) so it stays re-syncable, and every
repo-specific rule goes in `.vale/Repo/` instead.

## Docs-sync gate

A separate CI check ([`.github/workflows/docs-check.yml`](.github/workflows/docs-check.yml), backed
by [`scripts/check-docs-sync.cjs`](scripts/check-docs-sync.cjs)) enforces that CLI changes ship with
documentation. The canary is `src/cli/help.ts` (the authoritative `DEFAULT_HELP` usage block): when
a PR changes it, the check fails unless the PR also updates a docs surface (`README.md` or
`docs-site/src/content/docs/commands.md`). New flags and commands edit the help block, so this
catches the common case of adding a flag without documenting it. If a change genuinely needs no
docs, add the `docs-not-needed` label to the PR to bypass the gate (locally, run the command with
`DOCS_CHECK_BYPASS=1`).

## Slow tests and CI shards

Starting a process is slow on native Windows, so tests that run git, gitleaks or nomad itself take
most of the CI time there. CI splits the suite over several jobs, called shards: five on native
Windows, and two for each Node version on Linux.

- [`vitest.config.ts`](vitest.config.ts) finds the test files that start processes, directly or
  through a shared helper, and runs only a few of them at once. You don't need to list your file
  there.
- [`src/test-support/shard-sequencer.ts`](src/test-support/shard-sequencer.ts) spreads the files
  over the shards by the minutes in its `MINUTES` table, and starts the slowest files first.
- [`.github/workflows/tests.yml`](.github/workflows/tests.yml) sets the number of shards and the
  time limit.

When you add or extend a slow test:

- **Add the file to `MINUTES`** if it takes about a minute or more on native Windows. CI does not
  warn you if you forget. A file that is not in the table counts as a few seconds, and can push its
  shard over the time limit. As a rough start, enter ten times what the file takes on your machine.
  Then replace it with the real time from the job log, which has a line for each file.
- **Use the shared setups** in [`src/test-support/`](src/test-support/). `useTwoHosts` is for
  running nomad on two machines. It builds everything once per test file, including any extra steps
  you pass to it, and gives each test a copy. `makeSyncedWorld` is for calling the code directly. It
  reuses only the empty Git repos and does the rest for each test.
- **Run the whole CLI in one or two tests for each behavior,** and test the variations by calling
  the code directly. A test that runs the CLI often takes 15 to 40 seconds on native Windows.
- **Leave repeats out on native Windows.** `itOffWindows` and `fewerOnWindows` from
  [`src/test-support/windows-repeats.ts`](src/test-support/windows-repeats.ts) skip a test, or some
  rows of an `it.each`, there. Keep the tests about paths, links, line endings, upper and lower
  case, and files that become folders.

If a shard gets close to the time limit:

1. Correct the table where the times in the job logs differ. Runners differ in speed, so shards with
   the same amount of work can still finish minutes apart.
2. Split the longest test file if it takes most of the shard's time. The tests in one file run one
   after another, so more shards do not make it faster.
3. Add a shard in [`.github/workflows/tests.yml`](.github/workflows/tests.yml). Each entry in the
   list names the total, so change them all: `1/4` becomes `1/5`, and so on. Linux and native
   Windows each have their own list.

[`.github/workflows/macos.yml`](.github/workflows/macos.yml) runs the suite on macOS after each push
to `main` that changes more than docs, not on pull requests, as free macOS runners can be hard to
get. If your change affects how nomad handles file names, links or paths, start it by hand for your
branch: macOS ignores upper and lower case, and takes both ways to write an accented letter for one
name. A release PR runs the suite on Linux and native Windows only, so before you merge one, check
that the last macOS run on `main` passed.

If slow tests time out at random, lower `maxWorkers` for the `subprocess` project in
[`vitest.config.ts`](vitest.config.ts).

## Dependency management

The policy below is already encoded in the configs; this section records the reasoning so it does
not have to be reverse-engineered from them.

- **Ranges express intent, the lockfile guarantees installs.** Dependencies in
  [`package.json`](package.json) use caret (`^`) ranges to state compatibility intent, while the
  committed [`package-lock.json`](package-lock.json) is the single source of reproducible installs.
  CI and the documented setup use `npm ci`, which installs the locked tree exactly and fails if the
  lockfile and manifest disagree. Always commit the lockfile changes that an install produces.
- **Dependabot drives updates.** [`.github/dependabot.yml`](.github/dependabot.yml) opens update PRs
  for both the `npm` and `github-actions` ecosystems (weekly, monthly for the docs site), so bumps
  are reviewed rather than applied by hand. To keep the noise down it batches updates into grouped
  PRs and routes the commit prefixes (`deps` / `deps-dev`) through release-please so the bumps land
  under the changelog's Dependencies section.
- **`@types/node` majors are held back on purpose.** The config ignores `@types/node` major bumps so
  the type surface stays pinned to the lowest supported runtime. Letting it float would let a
  newer-Node-only API typecheck cleanly and then crash at runtime on the supported floor.
- **Hard pins are reserved for behavior-sensitive externals that are not npm range deps.** Two cases
  are pinned exactly rather than ranged: the gitleaks version, kept as a single
  `GITLEAKS_PINNED_VERSION` in [`src/core/config.ts`](src/core/config.ts) and mirrored in the
  workflow YAMLs that install it, with
  [`src/core/config.gitleaks-pin.test.ts`](src/core/config.gitleaks-pin.test.ts) asserting that they
  stay in lockstep so a CI bump that misses the constant fails the suite; and first-party GitHub
  Actions, which are SHA-pinned for supply-chain integrity (Dependabot still proposes the bumps).
- **Do not exact-pin runtime dependencies in `package.json`.** claude-nomad is published to npm, so
  pinning a runtime dependency to an exact version blocks consumers from deduping it against their
  own tree and adds upgrade-PR churn that the committed lockfile already makes unnecessary. Pin in
  the lockfile (automatic), not in the manifest ranges.

One grouping choice is deliberate: Dependabot puts dev-dependency `patch` updates in one PR and
`minor` updates in another, because a PR that holds only patches merges itself once the required
checks pass. A production update arrives as its own PR. Production minors are the likeliest to carry
behavior change, so they get individual review while the lower-risk batches stay consolidated.

## Mutation testing

Stryker flags tests that kill zero mutants across a module's mutation report. A zero-kill test is
one that no code change in that module could cause to fail; it is a candidate for removal if it is
redundant with a richer sibling. Use this workflow to identify and triage those candidates.

**Mutation testing is local-only.** Runtime is 20 to 60 minutes for a full sweep, so it is never
wired into CI. Run it as a hygiene exercise, not as part of the normal development loop.

### Running per-module

The committed [`stryker.config.mjs`](stryker.config.mjs) contains the project defaults. Run one
module at a time, scoping the mutate target (and ideally the test files):

```bash
npx stryker run \
  --mutate "src/<module>.ts" \
  --testFiles "src/<module>.test.ts"
```

`--testFiles` is optional but recommended: without it Stryker pulls in every test related to the
mutated module, which makes the dry run and each mutant slower.

A test only registers kills against the files in `--mutate`. A test file that mostly exercises a
sibling module shows its tests as zero-kill in the owning module's report, so cross-reference
candidates against the sibling's report before treating them as dead. A sibling with no test file of
its own never gets a sweep, so mutate it alongside its parent
(`--mutate "src/<module>.ts,src/<module>.<part>.ts"`). For example, `src/sync/hooks-filter.ts`
re-exports `isGsdHookEntry` from `src/sync/hooks-filter.classify.ts`: mutating only
`hooks-filter.ts` reports every `isGsdHookEntry` test as zero-kill, while adding
`hooks-filter.classify.ts` shows them all killing.

Reports land in `reports/mutation/` (gitignored). Archive each module's
`reports/mutation/mutation.json` under a per-module name (for example
`reports/archive/<module>.json`) before moving to the next module, or the file will be overwritten.
Incremental mode is off on purpose: it folds earlier modules' results into each report, which makes
every archive cumulative and its counts wrong. To resume a multi-session sweep, skip the modules
that already have an archive.

### Resolved limitation: HOME-based test isolation

Modules whose tests swap `process.env.HOME` to a temp directory were previously blocked from
mutation testing by two stacked issues, both now fixed. First,
[`src/core/config.ts`](src/core/config.ts) resolved its paths at module load time; the call-time
resolvers (`home()`, `claudeHome()`, `repoHome()`, `backupBase()`) removed that. Second, Stryker's
vitest runner forces `pool: 'threads'`, and a worker thread's `process.env` mutations update only
that isolate's copy while `os.homedir()` reads the real process environ and never sees them;
`home()` therefore reads `process.env.HOME` directly (empty string falls through to `os.homedir()`),
pinned by a worker-thread probe test in [`src/core/config.test.ts`](src/core/config.test.ts).

All HOME-swapping modules now pass the Stryker dry run and can be swept normally.

### Triage

After running a module, list zero-kill candidates:

```bash
node scripts/find-zero-kill-tests.mjs reports/archive/<module>.json
```

[`scripts/find-zero-kill-tests.mjs`](scripts/find-zero-kill-tests.mjs) emits one `ZERO-KILL` line
per candidate and exits 0 (no output means every test in the report kills at least one mutant).

Review each candidate against the keep/delete criterion:

- **Delete** only when the test is redundant with a richer sibling in the same file, a literal
  duplicate, or a narrow early test that is fully subsumed by a later broader test.
- **Keep** when the test pins a distinct documented behavior (for example, a specific error path or
  an empty-input contract), guards a branch that Stryker does not mutate, or is the sole
  documentation of a behavioral contract.

Zero-kill results from subprocess-based tests (for example, `commands/adopt`) are expected false
positives: Stryker cannot observe kills that happen inside a spawned child process. Keep those tests
without further analysis.

**Security modules default to keep.** Tests in
[`src/commands/push/checks.ts`](src/commands/push/checks.ts),
[`src/commands/push/gitleaks*.ts`](src/commands/push/gitleaks.ts),
[`src/commands/redact/*.ts`](src/commands/redact/redact.ts),
[`src/commands/push/recovery/*.ts`](src/commands/push/recovery/recovery.ts),
[`src/core/utils.lockfile*.ts`](src/core/utils.lockfile.ts), and
[`src/core/config.sharedDirs.guard.ts`](src/core/config.sharedDirs.guard.ts) are never bulk-deleted.
A zero-kill result in a security module often documents a refusal or containment invariant that
mutation testing does not exercise (for example, a traversal-guard rejection path). Delete a
security-module test only with an explicit recorded rationale.

### Coverage guardrail

After each deletion, run:

```bash
npm run coverage
```

If the deletion uncovers lines in the touched source file, revert it. The test was load-bearing for
coverage, not dead weight. CI fails when the whole suite covers less than 100% of the statements,
branches, functions or lines in `src/`. The coverage table names the lines that no test ran.

## Branch naming

Branch off `main` with a `<type>/<slug>` name, where `<type>` is a Conventional Commit type (for
example `feat/path-remap-fix`, `fix/lockfile-race`, `docs/contributing`). Do not commit directly to
`main`.

## Commit messages

Commits follow [Conventional Commits](https://www.conventionalcommits.org/):
`<type>(optional scope): subject`, imperative mood, no trailing period. The enforced type list
(which extends the conventional set with `deps` and `deps-dev`) lives in
[`commitlint.config.js`](commitlint.config.js); that config, run by the commit-msg hook, is what
passes or fails your message. Keep the subject under about 72 characters. Bodies and footers are
free-form prose: the per-line length caps are disabled in the config, so write paragraphs as single
long lines and let the renderer soft-wrap.

## Pull requests

Keep PRs terse. The body is a short Summary, one or two bullets of what changed and why; GitHub
pre-fills [the template](.github/PULL_REQUEST_TEMPLATE.md). Do not add a test-plan checklist, do not
paste metrics that CI already reports, and do not include attribution trailers. The PR title must
itself be a valid Conventional Commit subject (a CI check enforces this).

## Releases

Releases are automated by release-please, which reads Conventional Commit types to decide both the
version bump and the changelog grouping:

- `feat` triggers a minor bump; a `!` suffix or a `BREAKING CHANGE:` footer bumps minor while the
  version is 0.x (major from 1.0 on); every other Conventional Commit type in the config (`fix`,
  `perf`, `docs`, `refactor`, `test`, `build`, `ci`, `chore`, `style`, `deps`, `deps-dev`) triggers
  a patch bump.
- The type only decides which changelog section the entry lands in, not whether a release happens.
  None of these types is marked `hidden` in
  [`release-please-config.json`](release-please-config.json), so any one of them landing on `main`
  is enough to cut a release. The full type-to-section mapping lives there.

Two per-PR escape hatches override the computed version when you need them: add a
`Release-As: <version>` footer to force a specific version, or wrap a replacement message in a
`BEGIN_COMMIT_OVERRIDE` / `END_COMMIT_OVERRIDE` block in the squashed PR body.

Before merging a release PR, the maintainer runs `scripts/release-check.py --new <checkout>` with a
checkout of the release branch. It covers what the tests don't: the new and the last published
version side by side on a real setup, two machines on different versions, and a first sync with the
installed package. It takes about 20 minutes and needs Linux or WSL2 with Python 3, `bwrap` and
`gitleaks`. Nothing real is changed, and nomad has no network while it runs. It exits 1 if it finds
a problem. Files or output that differ between the versions need a look, as each difference must be
an intended change. After publishing, `--new <version> --only fresh` tests the package from npm.
