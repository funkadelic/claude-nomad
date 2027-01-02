# Changelog

## [0.73.0](https://github.com/funkadelic/claude-nomad/compare/v0.72.0...v0.73.0) (2027-01-02)


### Added

* **push:** name each finding when a push stops without a terminal ([#907](https://github.com/funkadelic/claude-nomad/issues/907)) ([518136f](https://github.com/funkadelic/claude-nomad/commit/518136f7314436273b771fdb0d2b771f0677d196))


### Changed

* clear three SonarCloud code smells ([#906](https://github.com/funkadelic/claude-nomad/issues/906)) ([13ad302](https://github.com/funkadelic/claude-nomad/commit/13ad302f6771864e8a6f0275233cb860854ddd63))

## [0.72.0](https://github.com/funkadelic/claude-nomad/compare/v0.71.5...v0.72.0) (2027-01-02)

### What's new

`nomad pull` and `nomad sync` no longer undo your skill edits, and a push that did not go out is sent the next time.

**Your own skills**

* Pull and sync keep files that you changed or added in `~/.claude/skills` and have not pushed yet. They name these files, and the next push sends them. Before, pull put the synced version back and your edit was only in the backup folder.
* If another machine deleted a skill and you changed one of its files here, the whole skill stays. If you only added new files to it, the skill goes, and your files are in the backup folder.
* To go back to an older text of a skill file, push before you pull. Otherwise nomad takes it for an old copy and replaces it, after a backup.

**Pushes that did not go out**

* If GitHub refuses a push or the connection drops, run `nomad push` or `nomad sync` again. It sends your files as they are now. Before, nomad said that there was nothing to commit, and you had to send the commit with Git.
* If you take text out after GitHub refused it, the next push or sync does not send it. The same goes for a new file that you delete.
* `nomad drop-session` also works for a session in a push that did not go out.

**A machine you have not used for a long time**

* `nomad pull --take-synced` replaces the `.planning/` files and project `CLAUDE.md` files that differ with the synced versions, even ones you edited there. It saves your copies first. Add `--dry-run` to see the names.

**Still open**

* If you run `nomad pull` between a refused push and the next one, pull can bring back text that you took out, and the next push sends it. Pull warns you first. Run `nomad push` or `nomad sync` instead.
* Do not use `nomad sync` if you push to a fork. It can put older sessions back.

### Added

* **pull:** add --take-synced to replace old project files ([#901](https://github.com/funkadelic/claude-nomad/issues/901)) ([4d5af11](https://github.com/funkadelic/claude-nomad/commit/4d5af114b35f26b7216739e12c530499dbf42624))


### Fixed

* **push:** send commits that an earlier push could not send ([#905](https://github.com/funkadelic/claude-nomad/issues/905)) ([f969b54](https://github.com/funkadelic/claude-nomad/commit/f969b545684e8828e51bd6eb1837bab101dd9ae2))
* **skills:** keep unsent skill edits on pull ([#902](https://github.com/funkadelic/claude-nomad/issues/902)) ([f2e2516](https://github.com/funkadelic/claude-nomad/commit/f2e25168dcf440b609d6495e91c5e71fc405fbe0))


### Changed

* fail when coverage is under 100% ([#900](https://github.com/funkadelic/claude-nomad/issues/900)) ([23532be](https://github.com/funkadelic/claude-nomad/commit/23532be465e785cb2bb27137268b94afb4b1e14b))
* publish to npm without running the tests again ([#894](https://github.com/funkadelic/claude-nomad/issues/894)) ([f111e76](https://github.com/funkadelic/claude-nomad/commit/f111e761b5317eac19b11a362c2cac4eddebb510))
* run the tests on release PRs ([#898](https://github.com/funkadelic/claude-nomad/issues/898)) ([8f43877](https://github.com/funkadelic/claude-nomad/commit/8f4387793709f1901721fbbc2359c6fcf6e1fda9))
* split the Linux tests over two jobs per Node version ([#897](https://github.com/funkadelic/claude-nomad/issues/897)) ([3477e16](https://github.com/funkadelic/claude-nomad/commit/3477e16bda0f4f4be5eb6e44c1900e1097247a2d))
* split the native Windows tests over five jobs ([#893](https://github.com/funkadelic/claude-nomad/issues/893)) ([14b022f](https://github.com/funkadelic/claude-nomad/commit/14b022fac1cacd21c40dd73b2a6926833510c0a6))


### Testing

* run repeated CLI tests only off native Windows ([#896](https://github.com/funkadelic/claude-nomad/issues/896)) ([328e3ef](https://github.com/funkadelic/claude-nomad/commit/328e3ef0c9e2dc50283c477453ac4fb699a520b5))
* **skills:** split the slow test file and build its setup once ([#904](https://github.com/funkadelic/claude-nomad/issues/904)) ([a66cfc4](https://github.com/funkadelic/claude-nomad/commit/a66cfc4ac197162d3fa9924d5f1ca4fd8866a95c))


### Dependencies

* bump minimatch from 11.0.12 to 11.0.27 ([#899](https://github.com/funkadelic/claude-nomad/issues/899)) ([995dd3e](https://github.com/funkadelic/claude-nomad/commit/995dd3e803a44b70c8af34f700d01dccab0690f8))
* bump the astro group in /docs-site with 2 updates ([#903](https://github.com/funkadelic/claude-nomad/issues/903)) ([10089e1](https://github.com/funkadelic/claude-nomad/commit/10089e13d99ecd92b0275892c971c92e48eed32e))

## [0.71.5](https://github.com/funkadelic/claude-nomad/compare/v0.71.4...v0.71.5) (2026-12-31)

### What's new

This release fixes a case where `nomad push` could send a secret without scanning it. It also makes `nomad push --dry-run` faster and fixes several misleading messages.

Version 0.71.4 was never published to npm. Its changes are all in this release.

**Commits you made by hand**

* If you committed something yourself in the sync repo, `nomad push` sent that commit without scanning it. It now scans every unsent commit on the current branch, including the commit messages. If one has a secret, push sends nothing and gives you the command to undo the commits and keep your files. `nomad push --dry-run` and `nomad sync` do the same check.
* When there is nothing else to send, nomad scans such commits before it tells you to send them with `git push`.

**Secret scan**

* `nomad push --dry-run` scans only what a push would send. It is faster with many sessions, and it no longer reports secrets in text that is already synced.
* Git commit ids are no longer reported as Sourcegraph tokens. Sourcegraph tokens from before the `sgp_` prefix look the same as commit ids, so nomad now finds those older tokens only in some places, such as an `Authorization` header.
* When the scan runs out of time, nomad says so. Before, it showed a raw error or said that it had found a secret.

**Pull**

* `nomad pull` no longer says that you edited a `.claude` file that only another machine changed. It lists those files separately.

**Check what was already sent**

If you ever committed by hand in the sync repo, look at those commits. Replace any password, token or key in them with a new one, because it stays in the Git history. This command, run in your sync repo, lists the commits that nomad did not make:

```bash
git log --format='%h %ad %s' --date=short --invert-grep --grep='^chore: sync from '
```

**Still open**

* If Git is set to push all matching branches (`push.default=matching`), a push can still send unsent commits on your other branches without scanning them.

### Testing

* let the test of unsent commits pass without gitleaks ([#891](https://github.com/funkadelic/claude-nomad/issues/891)) ([ed862fc](https://github.com/funkadelic/claude-nomad/commit/ed862fcd52462a8fcf73567e486f1c4c93f495a4))


### Dependencies

* bump js-yaml from 4.3.2 to 4.3.3 ([#890](https://github.com/funkadelic/claude-nomad/issues/890)) ([6f4cff9](https://github.com/funkadelic/claude-nomad/commit/6f4cff94b000435b18f2861eb6e9f9ef09ca821d))

## [0.71.4](https://github.com/funkadelic/claude-nomad/compare/v0.71.3...v0.71.4) (2026-12-30)

### What's new

This release fixes a case where `nomad push` could send a secret without scanning it. It also makes `nomad push --dry-run` faster and fixes several misleading messages.

**Commits you made by hand**

* If you committed something yourself in the sync repo, `nomad push` sent that commit without scanning it. It now scans every unsent commit on the current branch, including the commit messages. If one has a secret, push sends nothing and gives you the command to undo the commits and keep your files. `nomad push --dry-run` and `nomad sync` do the same check.
* When there is nothing else to send, nomad scans such commits before it tells you to send them with `git push`.

**Secret scan**

* `nomad push --dry-run` scans only what a push would send. It is faster with many sessions, and it no longer reports secrets in text that is already synced.
* Git commit ids are no longer reported as Sourcegraph tokens. Sourcegraph tokens from before the `sgp_` prefix look the same as commit ids, so nomad now finds those older tokens only in some places, such as an `Authorization` header.
* When the scan runs out of time, nomad says so. Before, it showed a raw error or said that it had found a secret.

**Pull**

* `nomad pull` no longer says that you edited a `.claude` file that only another machine changed. It lists those files separately.

**Check what was already sent**

If you ever committed by hand in the sync repo, look at those commits. Replace any password, token or key in them with a new one, because it stays in the Git history. This command, run in your sync repo, lists the commits that nomad did not make:

```bash
git log --format='%h %ad %s' --date=short --invert-grep --grep='^chore: sync from '
```

**Still open**

* If Git is set to push all matching branches (`push.default=matching`), a push can still send unsent commits on your other branches without scanning them.

### Fixed

* **pull:** do not call .claude files edited that only another machine changed ([#886](https://github.com/funkadelic/claude-nomad/issues/886)) ([fd6aac7](https://github.com/funkadelic/claude-nomad/commit/fd6aac7d586399ac863979b7f7f5a4e108c2c590))
* **push:** do not take Git commit ids for Sourcegraph tokens ([#885](https://github.com/funkadelic/claude-nomad/issues/885)) ([d59b862](https://github.com/funkadelic/claude-nomad/commit/d59b862caf09dfa05b444e26fd585676aae19a7c))
* **push:** say when the secret scan ran out of time ([#888](https://github.com/funkadelic/claude-nomad/issues/888)) ([b7c6e44](https://github.com/funkadelic/claude-nomad/commit/b7c6e446292c36bac514daf28bf9a6ebc333447f))
* **push:** scan commits made by hand before a push sends them ([#889](https://github.com/funkadelic/claude-nomad/issues/889)) ([db58300](https://github.com/funkadelic/claude-nomad/commit/db58300af48eda614fc521a8114e4dff9a64e57e))
* **push:** scan only what a push would send in the dry run ([#887](https://github.com/funkadelic/claude-nomad/issues/887)) ([280f831](https://github.com/funkadelic/claude-nomad/commit/280f831fc13e07a8c0c2af50748a45f9c6ec8ff8))


### Documentation

* say which files nomad merges ([#883](https://github.com/funkadelic/claude-nomad/issues/883)) ([f64a45c](https://github.com/funkadelic/claude-nomad/commit/f64a45c8d5ff616561381c09e5fe778f54b152d3))

## [0.71.3](https://github.com/funkadelic/claude-nomad/compare/v0.71.2...v0.71.3) (2026-12-29)

### What's new

This release fixes several cases where nomad could send a private file, and one where `nomad pull` got stuck. Most are edge cases you may never have run into. Run `nomad update` on all your machines anyway, because one with an older version can still send such files.

**Private files**

* If you lose a `.gitignore` in a memory folder, a skill or a project's `.claude`, `nomad push` no longer sends the files it hid. Push lists them, and `nomad pull` puts the `.gitignore` back.
* Deleting such a `.gitignore` no longer shares its files. To share them, empty or edit it, then push.
* Your private files in a skill, or in a folder of a project's `.claude`, stay private when another machine replaces that folder with a link.
* If another machine replaces a memory folder that has private files on your side, push, pull and sync stop before they send or change anything, also for your other projects. The message says how to keep the files private or share them.
* If you stop a push halfway, for example by closing the terminal, the next push no longer sends a temporary copy of a private memory file. nomad also removes such copies left by older versions, after a backup.

**Pull and sync**

* `nomad pull` no longer fails every time when another machine replaced a skill with a link and you still have a folder of that name. If your folder has private files, pull keeps it and says how to take the link. `nomad sync` can then stop before its push, so that it doesn't replace the link.
* When another machine deletes a skill, pull keeps files in it that nomad never syncs, such as `.env`.

**Check what was already sent**

Updating doesn't remove files that an older version sent. They stay in the Git history of your sync repo. If one held a password, token or key, replace it with a new one. These commands, run in your sync repo, find some of these cases:

```bash
# deleted .gitignore files: look at the files that were next to them
git log --no-renames --diff-filter=D --name-only -- '*.gitignore'

# temporary copies left by a stopped push
git log --no-renames --name-only --format= | grep -E '\.tmp\.[0-9]+$' | sort -u
```

**Still open**

* nomad never sends a `.gitignore` that hides itself (with `*`) in a skill or a project's `.claude`, so it can't put one back. If you lose it, write it again before you push.

### Fixed

* **pull:** do not get stuck on a skill folder that another machine replaced with a link ([#879](https://github.com/funkadelic/claude-nomad/issues/879)) ([484223b](https://github.com/funkadelic/claude-nomad/commit/484223b28be344b5cb99d394e4ee1f10768f1a1b))
* **pull:** keep a file private when another machine turns its folder into a link ([#871](https://github.com/funkadelic/claude-nomad/issues/871)) ([8291804](https://github.com/funkadelic/claude-nomad/commit/82918049c479a6d1b753effa5963716dc20c7104))
* **push:** keep memory files private when their .gitignore is missing ([#877](https://github.com/funkadelic/claude-nomad/issues/877)) ([cff9fc6](https://github.com/funkadelic/claude-nomad/commit/cff9fc6dff1945e50afbfa887a80b75e65e3078b))
* **push:** stop when another machine replaced a memory folder with private files ([#881](https://github.com/funkadelic/claude-nomad/issues/881)) ([1f0d386](https://github.com/funkadelic/claude-nomad/commit/1f0d386afcbc71eed8aa7e9eb81ff883f0776751))
* **sync:** do not send temporary files that a stopped push or pull left ([#878](https://github.com/funkadelic/claude-nomad/issues/878)) ([d1f785a](https://github.com/funkadelic/claude-nomad/commit/d1f785a5fdaeba33e2376804fd72c0caba6bc2f1))
* **sync:** keep files private when a skill or .claude lost its .gitignore ([#880](https://github.com/funkadelic/claude-nomad/issues/880)) ([c142ca0](https://github.com/funkadelic/claude-nomad/commit/c142ca08df44cf664f17765201ff223da268af0d))


### Changed

* add a script that checks a release on a real setup ([#869](https://github.com/funkadelic/claude-nomad/issues/869)) ([de7a1ca](https://github.com/funkadelic/claude-nomad/commit/de7a1ca5bc98692d98ef15f2078ecf7d3c2e5588))


### Documentation

* cover private folders that another machine replaced ([#882](https://github.com/funkadelic/claude-nomad/issues/882)) ([4eb48cd](https://github.com/funkadelic/claude-nomad/commit/4eb48cd110838060c8ea4ef1f324288c5a06ffdc))


### Dependencies

* bump actions/create-github-app-token from 3.4.0 to 3.5.0 ([#876](https://github.com/funkadelic/claude-nomad/issues/876)) ([3070265](https://github.com/funkadelic/claude-nomad/commit/307026559cc2a5116d6f8a881e28254f9279b439))
* bump googleapis/release-please-action from 5.0.3 to 5.0.4 in the actions-patch group ([#874](https://github.com/funkadelic/claude-nomad/issues/874)) ([7468f16](https://github.com/funkadelic/claude-nomad/commit/7468f169ecdb3c35025c6549607af88f351af032))
* bump SonarSource/sonarqube-scan-action from 8.5.1 to 9.0.0 ([#875](https://github.com/funkadelic/claude-nomad/issues/875)) ([7c6afce](https://github.com/funkadelic/claude-nomad/commit/7c6afce81e9e8482b6eeb0b99d17ac3c2110dd6b))
* bump the dev-dependencies group with 4 updates ([#873](https://github.com/funkadelic/claude-nomad/issues/873)) ([ccd3b2d](https://github.com/funkadelic/claude-nomad/commit/ccd3b2df9edc009f0698676a8165831711831b9e))
* bump the dev-dependencies-patch group with 3 updates ([#872](https://github.com/funkadelic/claude-nomad/issues/872)) ([0d4c023](https://github.com/funkadelic/claude-nomad/commit/0d4c0238d868731569d2544e9bf813994e02930d))

## [0.71.2](https://github.com/funkadelic/claude-nomad/compare/v0.71.1...v0.71.2) (2026-12-27)

### What's new

This release fixes several cases where nomad could send a private file or put an older copy over your edits. Most of them are edge cases you may never have run into. Run `nomad update` on all your machines anyway, because a private file that was sent once stays in the Git history of your sync repo.

There have been several releases in the past week, and they mostly closed cases like these.

**More likely to come up**

* If you change a file in your skills or a project's `.claude` and pull before you push, `nomad pull` and `nomad sync` now name the files they replaced or removed. The message says where the copies are.
* If a push stops, for example on a secret, the next pull no longer puts an older copy over a session or memory file that was never synced before. Lines added to an open session since then stay, and so does your fix if you removed a secret.
* If a push stops and you then hide one of its new files with a `.gitignore`, the next push no longer sends that file. This also works if you deleted the file, or if the rule came from another machine.

**Edge cases**

* If you keep memory files private with a `.gitignore`, `nomad pull` and `nomad sync` no longer put an older copy over your edits. An edited `.gitignore` in a memory folder is still replaced by its older copy.
* If you staged a file in the sync repo yourself and a `.gitignore` hides it by now, nomad saves your version to the backup folder, names it and doesn't send it.
* If a push is killed while it removes a private file together with its `.gitignore`, a later push no longer sends that file.
* `nomad push` no longer empties a project's memory folder when that folder is a link to its own copy in the sync repo.
* A few rare cases are still open. If a project's memory folder gets lost, run `nomad pull` before `nomad push`, so that its `.gitignore` comes back first.

### Fixed

* **pull:** keep an edited private memory file over its older copy ([#868](https://github.com/funkadelic/claude-nomad/issues/868)) ([787ad41](https://github.com/funkadelic/claude-nomad/commit/787ad41cbfb4b50bb77b204ebbb3f674a6e5e41f))
* **pull:** name edited skill and .claude files that a pull removes or replaces ([#867](https://github.com/funkadelic/claude-nomad/issues/867)) ([86d6cae](https://github.com/funkadelic/claude-nomad/commit/86d6cae1fa521970f2e97bdd340ac6bff30f5e63))
* **push:** do not send files a stopped push left staged once they are private ([#866](https://github.com/funkadelic/claude-nomad/issues/866)) ([38c860d](https://github.com/funkadelic/claude-nomad/commit/38c860d957d7e750153ac39f753b306c0bf892d9))
* **push:** keep a memory folder that links to its own synced copy ([#865](https://github.com/funkadelic/claude-nomad/issues/865)) ([cf1407e](https://github.com/funkadelic/claude-nomad/commit/cf1407e604a96ce2234daa5fbd04838d33106f47))


### Changed

* run the tests on macOS ([#863](https://github.com/funkadelic/claude-nomad/issues/863)) ([7512e18](https://github.com/funkadelic/claude-nomad/commit/7512e185c9defaeab132c6d8d67717595d719510))

## [0.71.1](https://github.com/funkadelic/claude-nomad/compare/v0.71.0...v0.71.1) (2026-12-27)

### What's new

This release fixes several cases where nomad could send private files, or hidden copies of secrets, to your sync repo. A machine is only protected once it has this version, so run `nomad update` on all of them.

* If nomad found a real secret in the past, replace it with a new one, even if you redacted it. An encoded copy may have been sent.
* If you use a `.gitignore` to keep files private, check that they aren't in your sync repo. Updating doesn't remove what was already sent.
* A few rare cases are still open.

**Private files and secrets**

* `nomad push` and `nomad sync` no longer send a private file in `.planning` or a memory folder when its `.gitignore` is only on this machine. They also keep back a private file in a skill or a project's `.claude` when another machine deleted its `.gitignore`.
* A private `.planning` file that you delete together with its `.gitignore` rule is no longer sent or brought back by a pull. If you delete a `.gitignore` in `.planning` but keep the files it hid, the next push shares them.
* On macOS and native Windows, nomad now stops when the name of a private file differs from another machine's file only in upper and lower case.
* `nomad push --redact-all`, Redact in the push menu and `nomad redact` now look for copies of the secret that the scan doesn't see, plain or in base64 or hex. If there is one, they change nothing and name the file and line.

**Sync between machines**

* `nomad pull` and `nomad sync` take a newer `.planning` file or project `CLAUDE.md` from another machine if you didn't edit it here. `nomad push` no longer sends your old copy over it. If both machines changed the file, the last push wins, and the text it replaced is in the backup folder and the Git history.
* After a pull that was killed or failed, `nomad push` holds back old, missing and cut-off files until a pull completes. It names the ones that may have your changes.
* `nomad push` and `nomad sync` stop when Git would send your files to the wrong branch or repo, where they could delete another machine's files. The message says how to fix it.
* A push no longer deletes a session file from the sync repo after a pull changed the upper and lower case of its name.
* The new docs page [When copies differ](https://funkadelic.github.io/claude-nomad/when-copies-differ/) shows what push and pull do when a file is not the same on two machines.

### Fixed

* keep private files private when only one machine has their .gitignore ([#859](https://github.com/funkadelic/claude-nomad/issues/859)) ([396561d](https://github.com/funkadelic/claude-nomad/commit/396561d69434ba6baea3558379913d3830af6a03))
* protect private files whose names differ only in case ([#856](https://github.com/funkadelic/claude-nomad/issues/856)) ([dc458e3](https://github.com/funkadelic/claude-nomad/commit/dc458e3314c5c3a0efcee36ee99477180f28b12b))
* **pull:** keep synced files safe after a pull that did not finish ([#857](https://github.com/funkadelic/claude-nomad/issues/857)) ([ac56d5b](https://github.com/funkadelic/claude-nomad/commit/ac56d5b7d1b80694bfeb9200ce0f8f017229fbcb))
* **push:** do not send a private planning file after it is deleted here ([#862](https://github.com/funkadelic/claude-nomad/issues/862)) ([72b1cff](https://github.com/funkadelic/claude-nomad/commit/72b1cff12d690a96b9c658a3b1d4ca0ecb41a4d8))
* **push:** stop when a push would go to the wrong branch or repo ([#854](https://github.com/funkadelic/claude-nomad/issues/854)) ([83e7d4b](https://github.com/funkadelic/claude-nomad/commit/83e7d4be4472a6cacabbecdd789dcd5ee707d5bc))
* **redact:** stop when a hidden copy of a secret would be left ([#860](https://github.com/funkadelic/claude-nomad/issues/860)) ([12783c7](https://github.com/funkadelic/claude-nomad/commit/12783c7099d666396a96f66cae259b8fd8182463))
* **sync:** take newer planning files that were not edited here ([#858](https://github.com/funkadelic/claude-nomad/issues/858)) ([1947f3f](https://github.com/funkadelic/claude-nomad/commit/1947f3f50ae76b72a70e6c16f95eb05edaf146c1))


### Documentation

* add a page on what nomad does when copies differ ([#861](https://github.com/funkadelic/claude-nomad/issues/861)) ([3342628](https://github.com/funkadelic/claude-nomad/commit/3342628bc06ae72d9af66a0770e1ad2b79c0c059))

## [0.71.0](https://github.com/funkadelic/claude-nomad/compare/v0.70.5...v0.71.0) (2026-12-26)

### What's new

This release keeps private files private in more cases. Run `nomad update` on every machine, because an older version can still send them.

* If a `.gitignore` hides a file and another machine removes that rule, `nomad push` no longer sends the file, even if you made it after your last push. It names the file and says how to share it. The same goes when only the other machine ever had the rule.
* If another machine shares a file with the same name as one of your private files but different content, `nomad push`, `nomad pull` and `nomad sync` now stop and change neither file. The message says how to keep the version you want. On macOS and native Windows, nomad doesn't notice names that differ only in upper and lower case yet.
* `nomad push` and `nomad sync` now name a `.planning` file or project `CLAUDE.md` when your copy replaces a version another machine may have changed. Your copy still wins, even if it is older, so run `nomad pull` and compare before you push. The first push after this update can name a version you already had.
* Broken or circular links in sessions and memory no longer crash a push or pull. Nomad names them and syncs the rest.
* A project folder or `.planning` that is a link to its synced copy now syncs without losing your edits.
* `nomad pull --force-remote` keeps your uncommitted changes in the sync repo when Git can't undo a stopped merge.
* `nomad push --redact-all` no longer repeats its message for a session it has just changed. It also stops listing Git commit hashes, and Claude Code's beta flags in project files and skills, as secrets.
* Most commands now start by printing the nomad version. The line goes to stderr, so scripts that read a command's output don't see it.

### Added

* **cli:** print the nomad version when a command runs ([#843](https://github.com/funkadelic/claude-nomad/issues/843)) ([0c9d098](https://github.com/funkadelic/claude-nomad/commit/0c9d09875dd7b309035d244fa1a20875e146f3a2))


### Fixed

* **extras:** keep edits in a project that links to its synced folder ([#847](https://github.com/funkadelic/claude-nomad/issues/847)) ([df41315](https://github.com/funkadelic/claude-nomad/commit/df41315cc1e57617dd40061c2b59c41a51fa357f))
* **pull:** keep uncommitted changes when a forced pull cannot abort a merge ([#846](https://github.com/funkadelic/claude-nomad/issues/846)) ([50e6c4c](https://github.com/funkadelic/claude-nomad/commit/50e6c4c94ea5f5430eb9b034d61155236e4394c2))
* **push:** keep a file private when only another machine had its ignore rule ([#850](https://github.com/funkadelic/claude-nomad/issues/850)) ([d42e3e5](https://github.com/funkadelic/claude-nomad/commit/d42e3e5193c1ef9c24224e93dc07acbb9bc093cf))
* **push:** keep new private files out when another machine removes their ignore rule ([#849](https://github.com/funkadelic/claude-nomad/issues/849)) ([bfb78e1](https://github.com/funkadelic/claude-nomad/commit/bfb78e1c4111f2e60bb300596d05848051e15355))
* **push:** name the .planning and CLAUDE.md versions it replaces ([#851](https://github.com/funkadelic/claude-nomad/issues/851)) ([ec7eff3](https://github.com/funkadelic/claude-nomad/commit/ec7eff32ba26719c5ffed92c71211e4596a05f7a))
* **push:** stop repeated messages and false secrets after Redact ([#844](https://github.com/funkadelic/claude-nomad/issues/844)) ([f704fd2](https://github.com/funkadelic/claude-nomad/commit/f704fd20f733cea5d0bb0005e7a21e4ac6d0f677))
* sync sessions and project files that are links without a crash ([#848](https://github.com/funkadelic/claude-nomad/issues/848)) ([9475b22](https://github.com/funkadelic/claude-nomad/commit/9475b22f2f6c69530d42b44b2aa09a8ef452db52))


### Documentation

* **contributing:** explain slow tests and CI shards ([#853](https://github.com/funkadelic/claude-nomad/issues/853)) ([ec7dce4](https://github.com/funkadelic/claude-nomad/commit/ec7dce4d5fc548294ffa5b985518b221ec8c5d39))


### Testing

* share the slow setups and start the slow files first ([#852](https://github.com/funkadelic/claude-nomad/issues/852)) ([d7b2f38](https://github.com/funkadelic/claude-nomad/commit/d7b2f38e8f4419ea1f5f43e75ee6c8204652ccae))

## [0.70.5](https://github.com/funkadelic/claude-nomad/compare/v0.70.4...v0.70.5) (2026-12-24)

### What's new

This release fixes more cases where `nomad push` could delete or overwrite synced files. Run `nomad update` on every machine, because an older version can still cause them.

* If a pull fails halfway, the next `nomad push` keeps another machine's files safe in more cases than 0.70.4 did. It can still send old or cut-off files, or delete files, mainly when the pull was killed or was the first one on that machine. If a pull doesn't finish, run `nomad pull` again before you push.
* If you change files by hand in the sync repo, `nomad push` saves copies before it undoes the changes. It names the files you haven't committed and says where the copies are. This covers skills, a project's `.claude` and, on native Windows, shared folders. To send such changes, run `nomad sync`, which pulls first.
* If a project's `CLAUDE.md` is a link to its own copy in the sync repo, `nomad push` no longer deletes that copy. If an older version already deleted it, push stops and shows you how to get it back.
* A push or pull that is interrupted no longer leaves a project's `CLAUDE.md` missing or half written.
* If a push stops and you then run `nomad pull` or `nomad sync`, the next `nomad push` now names the sessions and memory notes where your version replaces another machine's. Before, it didn't tell you. If your last push stopped and you have pulled since, the first push after this update can still miss it once.
* If you ran `git add` in the sync repo and then changed the file, `nomad pull`, `nomad push` and `nomad sync` save the staged version and name the file before Git drops it. The docs describe one exception, after a push that was refused.
* `nomad redact` exits with an error if the secret is still in the session, and lists the file and line. Before, it could report success. After Redact in the push menu or `nomad push --redact-all`, push also looks for copies, stops once and names them. The next push sends any that are still there.
* When push stops on a secret in a file it copies from your machine, it names that file, so you know which one to clean.

### Fixed

* **extras:** keep a project CLAUDE.md that links to its synced copy ([#836](https://github.com/funkadelic/claude-nomad/issues/836)) ([98b570a](https://github.com/funkadelic/claude-nomad/commit/98b570a7699844c660e13e62e9a9f7ea59849fd7))
* **pull:** keep synced files safe after a pull that failed halfway ([#838](https://github.com/funkadelic/claude-nomad/issues/838)) ([8bcfb95](https://github.com/funkadelic/claude-nomad/commit/8bcfb95d59f24d373d24e612edd29a8bbeeb3e2d))
* **push:** name the files it replaces after a stopped push and a pull ([#839](https://github.com/funkadelic/claude-nomad/issues/839)) ([cc86e21](https://github.com/funkadelic/claude-nomad/commit/cc86e21beea587ca28651919d3ab770712954a89))
* **push:** save and name unsent changes in the sync repo before undoing them ([#835](https://github.com/funkadelic/claude-nomad/issues/835)) ([38bc6b9](https://github.com/funkadelic/claude-nomad/commit/38bc6b9cec0385e009d27c215aa0dd4352617e77))
* **redact:** exit with an error when a secret is still there ([#841](https://github.com/funkadelic/claude-nomad/issues/841)) ([d9bc322](https://github.com/funkadelic/claude-nomad/commit/d9bc322a94195baa6f56fe4815fc5a3c0d414f93))
* save staged versions before a pull or push drops them ([#840](https://github.com/funkadelic/claude-nomad/issues/840)) ([1950dfa](https://github.com/funkadelic/claude-nomad/commit/1950dfa77fd10a1f57ae9c8ee869d940cca0531d))


### Changed

* split the native Windows tests into four jobs ([#842](https://github.com/funkadelic/claude-nomad/issues/842)) ([3b39d46](https://github.com/funkadelic/claude-nomad/commit/3b39d4681cc4b5701ef25733103136194976f125))

## [0.70.4](https://github.com/funkadelic/claude-nomad/compare/v0.70.3...v0.70.4) (2026-12-24)

### What's new

This release fixes cases where `nomad push` could delete your files or send a secret you didn't mean to share. Run `nomad update` on every machine, because an older version can still cause some of them.

* If a pull stops partway, or a synced folder on this machine is emptied, the next `nomad push` keeps your synced files. Before, it deleted them everywhere.
* If your home folder is mapped as a project and syncs its `.claude`, nomad no longer syncs your skills, settings and shared folders twice, which could delete them on every machine.
* Redact now works for secrets in a project's synced `.planning`, `.claude` and `CLAUDE.md` files. It replaces every secret in the file, after a backup. If nomad can't change a file, it tells you which one to edit yourself. `nomad push --redact-all` changes these files too, where it used to stop without changing anything.
* Redact now tells you when a secret is still there, such as an encoded one. Before, it could report success and the secret was pushed.
* Allow covers only the text you allowed. If a different secret lands on that line later, nomad asks again. Entries you already have keep working while their line stays the same.


### Fixed

* **extras:** keep skills, settings and shared folders when a project is the home folder ([#833](https://github.com/funkadelic/claude-nomad/issues/833)) ([f76bf9e](https://github.com/funkadelic/claude-nomad/commit/f76bf9eebc3a688219bbd430b9a090c80919918f))
* **push:** ask again when the text behind an allow entry changes ([#834](https://github.com/funkadelic/claude-nomad/issues/834)) ([de802c8](https://github.com/funkadelic/claude-nomad/commit/de802c8e45255a5ba0876aec7c75615f848b0c53))
* **push:** keep synced files after a stopped pull or when their folder was emptied ([#830](https://github.com/funkadelic/claude-nomad/issues/830)) ([dfad71c](https://github.com/funkadelic/claude-nomad/commit/dfad71c06d87ee52c919a38df984bf0635b785f0))
* **push:** redact secrets in synced project files ([#832](https://github.com/funkadelic/claude-nomad/issues/832)) ([ed9a41e](https://github.com/funkadelic/claude-nomad/commit/ed9a41e3b59107e32cea6e91656e3040e8f33b75))

## [0.70.3](https://github.com/funkadelic/claude-nomad/compare/v0.70.2...v0.70.3) (2026-12-23)

### What's new

This release fixes three more ways nomad could lose files you wanted to keep, and two crashes in `nomad pull`. Run `nomad update` on every machine, because each one is protected only after you update it.

* Choosing Drop session when `nomad push` finds a secret no longer deletes the copy of that session you synced earlier. Your local version stays too, and the next push asks about the secret again.
* `nomad push` could delete files your other machines had synced if Git wasn't tracking your sync repo's remote branch. Now `push`, `pull`, `sync` and `diff` stop and list the commands that fix it. Sync repos set up with `nomad init` aren't affected.
* If you stage a file with `git add` in a stuck sync repo and then change or delete it, `nomad pull --force-remote` now saves the staged version too, and tells you where the copy is.
* `nomad pull` no longer crashes on a machine that has no `~/.claude` folder yet. It creates the folder.
* `nomad pull` no longer crashes when another machine replaced a synced file with a link. Your old file is saved in the backup folder first.


### Fixed

* **pull:** create the Claude folder when it does not exist yet ([#828](https://github.com/funkadelic/claude-nomad/issues/828)) ([d3323c1](https://github.com/funkadelic/claude-nomad/commit/d3323c17fca279430d946326748906253563fa43))
* **pull:** replace a local file that became a link or a folder ([#829](https://github.com/funkadelic/claude-nomad/issues/829)) ([e6739bc](https://github.com/funkadelic/claude-nomad/commit/e6739bc5fa73ba9919382ba0d8f8dd931c9109c7))
* **pull:** save staged versions before --force-remote resets the sync repo ([#824](https://github.com/funkadelic/claude-nomad/issues/824)) ([3056ebb](https://github.com/funkadelic/claude-nomad/commit/3056ebbb2519989e405e85e5af060b03ed83f42c))
* **push:** keep the synced copy of a session when Drop takes it out of a push ([#826](https://github.com/funkadelic/claude-nomad/issues/826)) ([a424d73](https://github.com/funkadelic/claude-nomad/commit/a424d7390722ae54e450e158d8e905f3ce0fd154))
* **push:** stop when git does not track the remote branch ([#827](https://github.com/funkadelic/claude-nomad/issues/827)) ([2763973](https://github.com/funkadelic/claude-nomad/commit/27639737a361d21f1d085cf9d9b2dd8945f02e56))

## [0.70.2](https://github.com/funkadelic/claude-nomad/compare/v0.70.1...v0.70.2) (2026-12-23)

### What's new

This release fixes several ways nomad could lose or share files you wanted to keep. Run `nomad update` on every machine, because each one is protected only after you update it.

* If a `.gitignore` hides a file in a shared folder and another machine removes that rule, `nomad push` still doesn't send your file. It names the file and says how to share it if you want to.
* On macOS, Linux and WSL2, `nomad pull` and `nomad push` could overwrite a private file when another machine synced one with the same name. They now save your version first and tell you where the copy is.
* When two machines change the same session, the last push still wins, but it now names the session and prints a command that saves the other version. A session you deleted stays if another machine continued it. An old memory note no longer replaces a newer one.
* `nomad pull --force-remote` now saves your uncommitted edits before it resets a stuck sync repo, and names the files it changed.
* On native Windows, `nomad push` could skip an edit you made within a second of a pull. It now sends it.


### Fixed

* **pull:** save uncommitted changes before --force-remote resets the sync repo ([#822](https://github.com/funkadelic/claude-nomad/issues/822)) ([b532cbe](https://github.com/funkadelic/claude-nomad/commit/b532cbe72dfc8ac6568b77b7fa7530205fff0956))
* **push:** keep or name another machine's session changes ([#820](https://github.com/funkadelic/claude-nomad/issues/820)) ([249435b](https://github.com/funkadelic/claude-nomad/commit/249435bbaf8a177fb992e5e32338006e7ee30082))
* **push:** keep private files here when another machine removes their ignore rule ([#815](https://github.com/funkadelic/claude-nomad/issues/815)) ([4d44552](https://github.com/funkadelic/claude-nomad/commit/4d445528701f3427ec5d0615878460c4bcdfa392))
* **push:** send an edit made in the same second as the synced copy on native Windows ([#818](https://github.com/funkadelic/claude-nomad/issues/818)) ([85e3a98](https://github.com/funkadelic/claude-nomad/commit/85e3a98fd26118984e7693ab595d98ffb05777e0))
* **sync:** save private files before another machine's version replaces them ([#821](https://github.com/funkadelic/claude-nomad/issues/821)) ([224521d](https://github.com/funkadelic/claude-nomad/commit/224521d9d21c6465538559279d817341cb07df33))


### Changed

* balance the Windows test jobs by time ([#819](https://github.com/funkadelic/claude-nomad/issues/819)) ([9b48d24](https://github.com/funkadelic/claude-nomad/commit/9b48d2479c2f9e9faeb5b1e9ad799f84ff6023e9))


### Documentation

* say what --force-remote saves and what a dry run changes ([#823](https://github.com/funkadelic/claude-nomad/issues/823)) ([e691207](https://github.com/funkadelic/claude-nomad/commit/e691207ac9fff047395ba1ffa0f6141f9f44654f))


### Dependencies

* bump postcss-selector-parser from 6.1.5 to 6.1.6 in /docs-site ([#816](https://github.com/funkadelic/claude-nomad/issues/816)) ([1c6b890](https://github.com/funkadelic/claude-nomad/commit/1c6b8909d45ac5659e8e9ebf7ab6bee483cd1c7f))

## [0.70.1](https://github.com/funkadelic/claude-nomad/compare/v0.70.0...v0.70.1) (2026-12-22)

### What's new

**Update all your machines before you push from any of them.** Run `nomad update` on each one. A machine on an older version can still overwrite what the others synced, without a warning.

* `nomad push` now keeps skills, project `.claude` folders and sessions that another machine changed and this one didn't. If both changed the same file or session, push sends this machine's copy.
* After updating, run `nomad pull` on each machine before you push. If you skip it, your first push can still replace newer files in a project's `.claude` folder with older ones. Pull overwrites any skill and `.claude` edits you haven't pushed, but backs them up first.


### Fixed

* clean up small gaps in init, crash reports and the Windows pull summary ([#797](https://github.com/funkadelic/claude-nomad/issues/797)) ([0fff2ff](https://github.com/funkadelic/claude-nomad/commit/0fff2ffeb090a300e77fe01d5e07c02998de5327))
* **push:** do not let a secret-looking string in a gsd file block push ([#796](https://github.com/funkadelic/claude-nomad/issues/796)) ([ad56a1f](https://github.com/funkadelic/claude-nomad/commit/ad56a1f02253cfdc1edf6a2dd39c1195c304094b))
* **push:** keep a session another machine continued ([#812](https://github.com/funkadelic/claude-nomad/issues/812)) ([8d36b81](https://github.com/funkadelic/claude-nomad/commit/8d36b81ccfaa4e7f26a9d269dcfe24fa12a03f79))
* **push:** keep sessions another machine synced that this one has not pulled ([#799](https://github.com/funkadelic/claude-nomad/issues/799)) ([a288599](https://github.com/funkadelic/claude-nomad/commit/a2885990fab16d25634f5481e7190469d2562883))
* **push:** leave a skill that is a link to its own synced copy alone ([#810](https://github.com/funkadelic/claude-nomad/issues/810)) ([384f15d](https://github.com/funkadelic/claude-nomad/commit/384f15dbf30a9bf8dae4bf1811f6e87f8aa2a442))
* **push:** show progress while push removes secrets and scans again ([#794](https://github.com/funkadelic/claude-nomad/issues/794)) ([d4b4280](https://github.com/funkadelic/claude-nomad/commit/d4b42802fa317c60db7c5ff1a4c4387b78c11312))
* show hidden characters in file names instead of printing them raw ([#795](https://github.com/funkadelic/claude-nomad/issues/795)) ([a985134](https://github.com/funkadelic/claude-nomad/commit/a985134cef502d30ecac294c6730a8243ee33591))
* stop push from overwriting or deleting files another machine synced ([#802](https://github.com/funkadelic/claude-nomad/issues/802)) ([13180af](https://github.com/funkadelic/claude-nomad/commit/13180afad46a9b2725720fe94c9029a05a8a67b5))


### Changed

* give the Windows tests 20 minutes ([#808](https://github.com/funkadelic/claude-nomad/issues/808)) ([98e767f](https://github.com/funkadelic/claude-nomad/commit/98e767f913735764486cfb9c8dfabf74e6bd7eb2))
* publish to npm from a job that installs no dependencies ([#807](https://github.com/funkadelic/claude-nomad/issues/807)) ([c159d19](https://github.com/funkadelic/claude-nomad/commit/c159d19463b389afc3124231bf22a59afe7ccd54))
* run the Sonar scan in its own job without a stored token ([#803](https://github.com/funkadelic/claude-nomad/issues/803)) ([a01239d](https://github.com/funkadelic/claude-nomad/commit/a01239d76e19c77babfc31f09ddf474bd87832d0))
* run the Windows tests in their own job, in three shards ([#813](https://github.com/funkadelic/claude-nomad/issues/813)) ([483a5e0](https://github.com/funkadelic/claude-nomad/commit/483a5e0aedd1ecf5c0882055abb4495375c363c2))
* scan GitHub Actions workflows with CodeQL ([#801](https://github.com/funkadelic/claude-nomad/issues/801)) ([5fe4626](https://github.com/funkadelic/claude-nomad/commit/5fe46269cb51eaddee20d8428950fa56e85db1b4))
* use optional chains the next typescript-eslint asks for ([#811](https://github.com/funkadelic/claude-nomad/issues/811)) ([96c6fda](https://github.com/funkadelic/claude-nomad/commit/96c6fdaf8fb2290f8706e3d87d4bbf3f209c6af0))


### Documentation

* **recovery:** explain how to push after a commit with a file over 100 MiB ([#798](https://github.com/funkadelic/claude-nomad/issues/798)) ([1b962f5](https://github.com/funkadelic/claude-nomad/commit/1b962f508c5b0f278e75b1bc907f8207ea270a4a))
* shorten and correct the docs ([#814](https://github.com/funkadelic/claude-nomad/issues/814)) ([3d5c1f2](https://github.com/funkadelic/claude-nomad/commit/3d5c1f26cdeb899847e236c7b93d14d1f2fff052))


### Testing

* **init:** cover a sync repo whose .git is a file ([#809](https://github.com/funkadelic/claude-nomad/issues/809)) ([0781ed6](https://github.com/funkadelic/claude-nomad/commit/0781ed6ffc8f2a11dbd7f24f0a95c2924660d7ef))


### Dependencies

* bump the actions-patch group with 4 updates ([#806](https://github.com/funkadelic/claude-nomad/issues/806)) ([58c8b9d](https://github.com/funkadelic/claude-nomad/commit/58c8b9d1500e4d8f1cc102900da76d758fabf752))
* bump the dev-dependencies group with 2 updates ([#805](https://github.com/funkadelic/claude-nomad/issues/805)) ([388b980](https://github.com/funkadelic/claude-nomad/commit/388b98086ce1a6cb33580ab88a86b10c539565df))
* bump the dev-dependencies-patch group across 1 directory with 2 updates ([#804](https://github.com/funkadelic/claude-nomad/issues/804)) ([4a4f33a](https://github.com/funkadelic/claude-nomad/commit/4a4f33ac0471abbe1a1bfb2b7b8b14935f61f914))

## [0.70.0](https://github.com/funkadelic/claude-nomad/compare/v0.69.15...v0.70.0) (2026-12-18)


### What's new

* `nomad init --remote <url>` sets up your sync repo on any Git host, such as GitLab, Codeberg or your own server. Create an empty, private repo there first. You don't need the `gh` tool.
* `nomad init`, `nomad push` and `nomad sync` now stop if GitHub says your sync repo is not private, because pushes include your full session transcripts. `nomad doctor` reports it too, and tells you when it can't check.
* The first `nomad push` to an empty repo now works. Until then, `nomad pull` and `nomad sync` tell you to push first. If `nomad init` fails partway, you can fix the problem and run it again.
* `nomad pull` and `nomad sync` no longer replace your own `CLAUDE.md`, `commands` or `rules` with the empty ones from `nomad init`. Run `nomad adopt <name>` to share yours.
* `nomad push` no longer sends changes to gsd's own hooks and agents, because gsd installs them on each machine itself.
* `nomad pull` no longer overwrites your `.planning` edits when it can't compare them with the synced copy. If your `.planning` folder is a symlink, pull no longer deletes the real files behind it when the folder is emptied on another machine.
* When `nomad push` refuses because of a git repo nested inside your project files, it now tells you which folder in your project to clean first.
* When several settings aren't in your sync repo yet, `nomad push` lists them one per line, with the command to save them at the end.


### Added

* **init:** add --remote to set up on any Git host ([#777](https://github.com/funkadelic/claude-nomad/issues/777)) ([072795d](https://github.com/funkadelic/claude-nomad/commit/072795dc8f5fce1a2b982032e3ebe8c7fdf7473f))
* **push:** refuse to push when the sync repo is not private ([#785](https://github.com/funkadelic/claude-nomad/issues/785)) ([f7626f2](https://github.com/funkadelic/claude-nomad/commit/f7626f2ab466f473352adaab8e7ea3cf8e9cd3be))


### Fixed

* **adopt:** refuse when shared in the sync repo is a symlink ([#784](https://github.com/funkadelic/claude-nomad/issues/784)) ([98d92f3](https://github.com/funkadelic/claude-nomad/commit/98d92f3ab0c4936f1c9d32c7f7f89016512c4b8e))
* check the github.com login when gh points at another server ([#786](https://github.com/funkadelic/claude-nomad/issues/786)) ([c1b4e84](https://github.com/funkadelic/claude-nomad/commit/c1b4e84043103b4f618df4bfe7ddd0ad3169641a))
* **init:** let init run again after it fails partway ([#781](https://github.com/funkadelic/claude-nomad/issues/781)) ([51df8c2](https://github.com/funkadelic/claude-nomad/commit/51df8c285feab2f5942e8495f01bdd75be86e663))
* **init:** refuse to reuse a GitHub repo that is not private ([#779](https://github.com/funkadelic/claude-nomad/issues/779)) ([a1772e4](https://github.com/funkadelic/claude-nomad/commit/a1772e4b701891c898e7dac872997855fbd9dee5))
* **pull:** ask for a push first when nothing has been pushed yet ([#776](https://github.com/funkadelic/claude-nomad/issues/776)) ([25a3e3d](https://github.com/funkadelic/claude-nomad/commit/25a3e3dd8a4337c22c60c453a09942e6cc76d55a))
* **pull:** keep .planning edits when nomad cannot compare the folder ([#789](https://github.com/funkadelic/claude-nomad/issues/789)) ([efd39f4](https://github.com/funkadelic/claude-nomad/commit/efd39f40fca2edda0f173a596d9668a684e423e2))
* **pull:** keep the real files when a symlinked .planning is emptied upstream ([#791](https://github.com/funkadelic/claude-nomad/issues/791)) ([9bf1b24](https://github.com/funkadelic/claude-nomad/commit/9bf1b2453ab7866c3267c4bd7621d8e8c6de7697))
* **pull:** keep your own files when the synced copy is still empty ([#778](https://github.com/funkadelic/claude-nomad/issues/778)) ([43001a6](https://github.com/funkadelic/claude-nomad/commit/43001a6074d10be5403357e39fddc81e5f546127))
* **push:** keep gsd hooks and agents out of the pushed commit ([#775](https://github.com/funkadelic/claude-nomad/issues/775)) ([4d6ede0](https://github.com/funkadelic/claude-nomad/commit/4d6ede0ff2741fa95e38d40e70c2dd89439a00a7))
* **push:** list unsaved settings one per line ([#793](https://github.com/funkadelic/claude-nomad/issues/793)) ([c96100d](https://github.com/funkadelic/claude-nomad/commit/c96100d3584c6a012f9c5d7c51619cd200cf0c87))
* **push:** make the first push to an empty repo work ([#773](https://github.com/funkadelic/claude-nomad/issues/773)) ([9417144](https://github.com/funkadelic/claude-nomad/commit/9417144beeeb199de1c515a317ceefd438a528b8))
* **push:** say which project folder to clean when push refuses a nested git repo ([#792](https://github.com/funkadelic/claude-nomad/issues/792)) ([6c1b0c8](https://github.com/funkadelic/claude-nomad/commit/6c1b0c83627c4dcc37a9de981ceb899d795a9090))


### Changed

* **doctor:** sync settings schema keys ([#780](https://github.com/funkadelic/claude-nomad/issues/780)) ([4062582](https://github.com/funkadelic/claude-nomad/commit/40625824a3dd197c68e6bef0ecc305d98bc97848))
* **doctor:** sync settings schema keys ([#790](https://github.com/funkadelic/claude-nomad/issues/790)) ([f0f0605](https://github.com/funkadelic/claude-nomad/commit/f0f0605b7c9f70be8e8246a2cada17001b060681))


### Documentation

* cover other Git hosts and correct what the first pull replaces ([#782](https://github.com/funkadelic/claude-nomad/issues/782)) ([ac21bef](https://github.com/funkadelic/claude-nomad/commit/ac21bef989e67623e78699d58d63b4974962916d))
* fix places where the docs were wrong about what nomad does ([#787](https://github.com/funkadelic/claude-nomad/issues/787)) ([7665146](https://github.com/funkadelic/claude-nomad/commit/7665146549c2bf1fdcd50e7263b4d8e96ac4837a))
* **plugin:** correct the minimum CLI version to 0.57.0 ([#783](https://github.com/funkadelic/claude-nomad/issues/783)) ([70c9ac3](https://github.com/funkadelic/claude-nomad/commit/70c9ac30113733d0554127da704ffd4a81129a43))

## [0.69.15](https://github.com/funkadelic/claude-nomad/compare/v0.69.14...v0.69.15) (2026-12-15)


### What's new

* `nomad push` no longer writes a crash report when a full disk, a permission problem or another file error stops it from copying your files. It now says what it couldn't copy and why, and nothing is committed or pushed. Fix the cause, then run `nomad push --full-scan` before any `nomad pull` or `nomad sync`, which could copy partial files back to your machine.
* `nomad doctor` no longer flags the Claude Code setting `inferenceIdpOidc` as unknown.


### Fixed

* **push:** show an error instead of a crash report when a copy fails ([#767](https://github.com/funkadelic/claude-nomad/issues/767)) ([08c0101](https://github.com/funkadelic/claude-nomad/commit/08c0101f36a110ea995cab4b84616cf5283d8a56))


### Changed

* **doctor:** sync settings schema keys ([#772](https://github.com/funkadelic/claude-nomad/issues/772)) ([11c5daf](https://github.com/funkadelic/claude-nomad/commit/11c5daf11adf83063b976d8b6a7a0d6eb792d139))
* group Dependabot patch updates separately ([#766](https://github.com/funkadelic/claude-nomad/issues/766)) ([0283ed3](https://github.com/funkadelic/claude-nomad/commit/0283ed3401ae178ff23e61a4797023f75783359a))


### Dependencies

* bump googleapis/release-please-action from 5.0.0 to 5.0.1 in the actions group ([#764](https://github.com/funkadelic/claude-nomad/issues/764)) ([c7657b8](https://github.com/funkadelic/claude-nomad/commit/c7657b898b8219ba91e166c7514bfd3e3351a202))
* bump sharp from 0.35.5 to 0.35.6 in /docs-site ([#770](https://github.com/funkadelic/claude-nomad/issues/770)) ([fc56da7](https://github.com/funkadelic/claude-nomad/commit/fc56da759aad17f9d9daee5b72704bcd83b34692))
* bump starlight-links-validator from 0.27.0 to 0.27.2 in /docs-site in the dev-dependencies-patch group ([#769](https://github.com/funkadelic/claude-nomad/issues/769)) ([0cfd628](https://github.com/funkadelic/claude-nomad/commit/0cfd628a9382bb74d02458b09f19d1bbe94f69dd))
* bump the actions-patch group with 3 updates ([#771](https://github.com/funkadelic/claude-nomad/issues/771)) ([dcb5f89](https://github.com/funkadelic/claude-nomad/commit/dcb5f89684a981662dce46c20c0f46ee8000bdd9))
* bump the astro group in /docs-site with 2 updates ([#768](https://github.com/funkadelic/claude-nomad/issues/768)) ([dd47f7c](https://github.com/funkadelic/claude-nomad/commit/dd47f7c0f0f7e223a883ada9c42ce418ca11c3d2))
* bump the dev-dependencies group across 1 directory with 3 updates ([#763](https://github.com/funkadelic/claude-nomad/issues/763)) ([d48b781](https://github.com/funkadelic/claude-nomad/commit/d48b781bcf97e23b7260455e3f5125329c388133))

## [0.69.14](https://github.com/funkadelic/claude-nomad/compare/v0.69.13...v0.69.14) (2026-12-12)


### What's new

* `nomad doctor` no longer flags newer Claude Code settings such as `idleCompaction`, `modelSettings`, `timeZone` and `maxEffortLevel` as unknown. Its list of known settings now comes from Claude Code's settings reference as well as the published schema, which lags behind new releases.
* `nomad doctor --check-schema` checks the settings reference too. When that page can't be reached, it checks against the schema alone and says so.


### Fixed

* **doctor:** recognize settings listed in the Claude Code docs ([#762](https://github.com/funkadelic/claude-nomad/issues/762)) ([f999c60](https://github.com/funkadelic/claude-nomad/commit/f999c60fdb49604bfe7dcf4e7160a65756ce8b62))


### Changed

* run the labeler on pull_request ([#756](https://github.com/funkadelic/claude-nomad/issues/756)) ([719067e](https://github.com/funkadelic/claude-nomad/commit/719067e2bce6d8a50314ea4d77dd633c6c58b3e6))


### Dependencies

* bump actions/setup-node from 7.1.0 to 7.2.0 in the actions group ([#757](https://github.com/funkadelic/claude-nomad/issues/757)) ([9a7e721](https://github.com/funkadelic/claude-nomad/commit/9a7e721a90f9861faecace201dbfb485eae95af3))
* bump cross-spawn from 7.0.6 to 7.1.2 ([#755](https://github.com/funkadelic/claude-nomad/issues/755)) ([ff741c9](https://github.com/funkadelic/claude-nomad/commit/ff741c96e9cdcb2ed97874fb658cbb2bf722cd11))
* bump minimatch to 11.0.12 ([#760](https://github.com/funkadelic/claude-nomad/issues/760)) ([1b51c6d](https://github.com/funkadelic/claude-nomad/commit/1b51c6d7c29ff2be3d0aee6dc7e5d6a5d755db31))
* bump the astro group in /docs-site with 2 updates ([#753](https://github.com/funkadelic/claude-nomad/issues/753)) ([4c81dcc](https://github.com/funkadelic/claude-nomad/commit/4c81dcc15cc990e08fd773174fd0b3ecdb25bca5))
* bump the dev-dependencies group across 1 directory with 11 updates ([#759](https://github.com/funkadelic/claude-nomad/issues/759)) ([c34ff4c](https://github.com/funkadelic/claude-nomad/commit/c34ff4c94957b9b432fb4d12e247722841fbc66c))

## [0.69.13](https://github.com/funkadelic/claude-nomad/compare/v0.69.12...v0.69.13) (2026-11-30)


### What's new

* `nomad push --dry-run` no longer writes a crash report when a disk-full, permission, or path-conflict error hits while it prepares the leak scan. The preview shows a "staging failed" row with the error and exits with code 1.


### Fixed

* **push:** show a staging error in the dry-run preview instead of a crash report ([#748](https://github.com/funkadelic/claude-nomad/issues/748)) ([479764f](https://github.com/funkadelic/claude-nomad/commit/479764f5ae50920959fa39effa7c63d0d57c3e60))


### Testing

* **remap:** run the session-copy symlink guard tests on Windows ([#749](https://github.com/funkadelic/claude-nomad/issues/749)) ([5873b44](https://github.com/funkadelic/claude-nomad/commit/5873b44ebb5226cebf5694017b8924874b7dd170))


### Dependencies

* bump the actions group across 1 directory with 5 updates ([#751](https://github.com/funkadelic/claude-nomad/issues/751)) ([948fc08](https://github.com/funkadelic/claude-nomad/commit/948fc08d84c0e1980fc55fa1432205aad8fa8535))
* bump the dev-dependencies group with 6 updates ([#752](https://github.com/funkadelic/claude-nomad/issues/752)) ([7f53e6d](https://github.com/funkadelic/claude-nomad/commit/7f53e6d990c2556c8888ac5d6ae9acd631f6cff5))

## [0.69.12](https://github.com/funkadelic/claude-nomad/compare/v0.69.11...v0.69.12) (2026-11-27)


### What's new

* If a git setting in your sync repo stops the secret scan from reading your changes, push now stops instead of reporting no leaks. The scan also catches secrets inside Git LFS files and other files git stores through a filter, and works when the sync repo's local git attributes file is read-only.
* `nomad redact` now finds every secret the push scan flags, including ones deep in long session transcripts, and leaves alone values you already allowed in `.gitleaksignore`, the same ones push lets through. One bad project name in `path-map.json` no longer stops it from finding your other sessions.
* A session file over GitHub's 100 MiB limit now stays on this machine with a warning, and push stops before committing anything GitHub would reject. The push summary and `nomad push --dry-run` no longer list a project whose only change was one of those files.
* Push no longer writes or deletes outside your sync repo when a session folder in it is a symlink, and a session file that turned into a folder, or the reverse, no longer breaks the push.


### Fixed

* make the secret scan fail instead of passing when it cannot read your changes ([#740](https://github.com/funkadelic/claude-nomad/issues/740)) ([19ec225](https://github.com/funkadelic/claude-nomad/commit/19ec225d9c6f1b177bb77ca2a054e1f15690ce06))
* **push:** catch secrets in Git LFS and other filtered files ([#741](https://github.com/funkadelic/claude-nomad/issues/741)) ([2311a27](https://github.com/funkadelic/claude-nomad/commit/2311a2789a787cc3475e9de83b29db7fbe92ca89))
* **push:** keep session copies inside the sync repo ([#745](https://github.com/funkadelic/claude-nomad/issues/745)) ([0e7bef4](https://github.com/funkadelic/claude-nomad/commit/0e7bef4354eeba9e1ab2fcf1aed7b08ea323d6fd))
* **push:** skip session files over GitHub's 100 MiB limit ([#742](https://github.com/funkadelic/claude-nomad/issues/742)) ([b9c5069](https://github.com/funkadelic/claude-nomad/commit/b9c5069b21b2fc6c70073c2c26b192b3d0786833))
* **push:** stop listing projects that only have oversized changes ([#746](https://github.com/funkadelic/claude-nomad/issues/746)) ([c491064](https://github.com/funkadelic/claude-nomad/commit/c4910641357af37d8ba2021a3e149973730ef4eb))
* **redact:** leave values you already allowed alone ([#739](https://github.com/funkadelic/claude-nomad/issues/739)) ([1d8fd06](https://github.com/funkadelic/claude-nomad/commit/1d8fd063534b24ae526c510aa2dbf3948fc7ddae))
* **redact:** scrub every secret the push scan flags ([#737](https://github.com/funkadelic/claude-nomad/issues/737)) ([1dc476a](https://github.com/funkadelic/claude-nomad/commit/1dc476ad5b4b5538a44a763b8d0430b2d16d9e1c))


### Changed

* **coderabbit:** add a review checklist ([#743](https://github.com/funkadelic/claude-nomad/issues/743)) ([6c418bb](https://github.com/funkadelic/claude-nomad/commit/6c418bb9fcdb7cbc8597462a13c02aa4d2a0ae0f))
* **cubic:** add nomad-specific review agents ([#744](https://github.com/funkadelic/claude-nomad/issues/744)) ([e694781](https://github.com/funkadelic/claude-nomad/commit/e694781dd56e0987fc9854dc9e81827944ccb083))
* **review:** stop flagging NOMAD_REPO in every test file ([#747](https://github.com/funkadelic/claude-nomad/issues/747)) ([8f75ccb](https://github.com/funkadelic/claude-nomad/commit/8f75ccb6ca84b1522c1ce2e6ac9844a3b87309a0))

## [0.69.11](https://github.com/funkadelic/claude-nomad/compare/v0.69.10...v0.69.11) (2026-11-24)


### What's new

* If you kept working in a session after your last push, the next `nomad pull` (or `nomad sync`) used to replace it with the shorter copy from the repo, losing everything since. Pull now keeps your longer copy and the next push sends it. The pull summary, `pull --dry-run` and `nomad diff` say how many sessions were kept. A session that changed on another machine still updates from the repo.
* `pull`, `push` and `sync` stop with an error when the connection to your sync repo drops or stalls, instead of waiting forever. A dead connection ends within about two minutes, and stall settings you already set in git config are left alone. If a push saved its commit but never sent it, the next `nomad push` says so and shows the `git push` command that sends it.
* Pull no longer deletes Claude Code worktrees under a project's `.claude/worktrees/`, which can hold uncommitted work, and push no longer copies them into the sync repo. Claude Code's `scheduled_tasks.lock` file no longer syncs.
* The pull warning for a project's `.claude` folder used to promise to keep your unpushed edits. It now says the synced copy replaces them. Run `nomad push` before pulling to keep them. `nomad sync` no longer lists those replaced files as pushed.
* Push can now remove files from the sync repo that nomad no longer syncs, such as files left behind after you remove a project from `path-map.json`. Before, those files blocked every push. Push also refuses unsafe project names in `path-map.json`.
* A lock left by a crashed run no longer blocks every pull and push when another program gets its process ID (Linux and WSL). Two runs starting at the same moment can no longer both take the lock.
* `pull`, `push` and `diff` now tell you to run `nomad doctor -v` to list unmapped projects, since plain `nomad doctor` doesn't show them.
* The docs now say that each machine has to install synced plugins itself, and explain how to set up per-project plugins on each machine.


### Fixed

* **extras:** correct the .claude pull warning and stop syncing the scheduled tasks lock ([#726](https://github.com/funkadelic/claude-nomad/issues/726)) ([ae9ffd8](https://github.com/funkadelic/claude-nomad/commit/ae9ffd834348b4c13e98f8fd9a8fd30fb5412a51))
* **git:** stop a dropped connection from hanging pull and push ([#729](https://github.com/funkadelic/claude-nomad/issues/729)) ([c43b737](https://github.com/funkadelic/claude-nomad/commit/c43b73769d6432b68757b8d1027a8f2fbc70994d))
* **lock:** narrow two races that let two nomad runs hold the lock at once ([#730](https://github.com/funkadelic/claude-nomad/issues/730)) ([ba03b7f](https://github.com/funkadelic/claude-nomad/commit/ba03b7f19b1865334f48a5d637e74d1f851f6d88))
* **lock:** stop a reused process ID from blocking every sync ([#731](https://github.com/funkadelic/claude-nomad/issues/731)) ([2de506b](https://github.com/funkadelic/claude-nomad/commit/2de506b40fa947d63bb69f883b5e2c545679657e))
* point the unmapped-projects hint at nomad doctor -v ([#721](https://github.com/funkadelic/claude-nomad/issues/721)) ([9004898](https://github.com/funkadelic/claude-nomad/commit/90048986f14f943df1f266e9f9701d2f8b0fd256))
* **pull:** keep sessions that grew since the last push ([#736](https://github.com/funkadelic/claude-nomad/issues/736)) ([2aa55a1](https://github.com/funkadelic/claude-nomad/commit/2aa55a1438c68bffd14730a1710f2d9b42e4b965))
* **push:** guard path-map keys and let a push delete files no longer synced ([#727](https://github.com/funkadelic/claude-nomad/issues/727)) ([92e1547](https://github.com/funkadelic/claude-nomad/commit/92e1547a0652bc548edf1f3cd45f1905a0804617))
* stop syncing Claude Code worktrees and let push remove newly blocked files ([#723](https://github.com/funkadelic/claude-nomad/issues/723)) ([14ada90](https://github.com/funkadelic/claude-nomad/commit/14ada90386f1b9f2b75bfef8fc9863341df071de))


### Changed

* remove redundant re2js override ([#735](https://github.com/funkadelic/claude-nomad/issues/735)) ([c08f658](https://github.com/funkadelic/claude-nomad/commit/c08f658f8387e46649e55411c80a480c479cf8ba))
* use named exit codes and fix stale source comments ([#728](https://github.com/funkadelic/claude-nomad/issues/728)) ([757b81f](https://github.com/funkadelic/claude-nomad/commit/757b81fc79095b089fbee88bd86be2491e7e461d))


### Documentation

* explain how to set up per-project plugins on each machine ([#724](https://github.com/funkadelic/claude-nomad/issues/724)) ([0bbe536](https://github.com/funkadelic/claude-nomad/commit/0bbe53623137be03b846bd9b08da31e5b545841d))
* say that each machine has to install synced plugins ([#725](https://github.com/funkadelic/claude-nomad/issues/725)) ([1a5b821](https://github.com/funkadelic/claude-nomad/commit/1a5b821d981c6f1339033c887950e3f4007b036c))


### Dependencies

* bump i18next from 26.3.3 to 26.7.2 in /docs-site ([#734](https://github.com/funkadelic/claude-nomad/issues/734)) ([c896469](https://github.com/funkadelic/claude-nomad/commit/c8964690dd67328ac4e6d465a064bfc3ab15a056))
* bump SonarSource/sonarqube-scan-action ([0b720d6](https://github.com/funkadelic/claude-nomad/commit/0b720d620c6a92a420b02e3cc480e837ec2c6d7c))
* bump the dev-dependencies group with 5 updates ([#732](https://github.com/funkadelic/claude-nomad/issues/732)) ([7720f67](https://github.com/funkadelic/claude-nomad/commit/7720f67b351ce0eceb563f79a8cda1928a3c9c4d))

## [0.69.10](https://github.com/funkadelic/claude-nomad/compare/v0.69.9...v0.69.10) (2026-11-20)


### What's new

* `nomad pull` no longer overwrites settings you added on one machine, such as a new `permissions.allow` rule in a list or a new plugin marketplace inside an existing setting. Pull leaves `settings.json` alone, and `nomad doctor` and `nomad push` tell you to run `nomad capture-settings`. Capture saves your addition to the repo without bringing back anything another machine removed.
* When a scan turns up thousands of findings, `nomad push` now lists every one. Before, it stopped at "scan failed". The beta-flag header Claude Code writes into every session transcript no longer counts as a leaked key, and a failed scan now says why it failed.
* If you use a gitleaks overlay (`.gitleaks.overlay.toml`), push now stops with an error when the overlay could hide a real secret or switch off a built-in rule. An overlay that worked in 0.69.9 may now be refused. The error names what to change, and the docs now show a corrected example overlay. `nomad doctor --check-shared` flags these overlays on every host, including hosts with no sessions to scan.
* `nomad redact` finds every secret even when you use an overlay, and it no longer rewrites Claude Code's beta flags.
* Setting and hook names that contain terminal control characters now print as a short hash, so they can't change how your terminal displays text.


### Fixed

* **capture-settings:** save new entries added under an existing setting ([#708](https://github.com/funkadelic/claude-nomad/issues/708)) ([27c856f](https://github.com/funkadelic/claude-nomad/commit/27c856f1f275b8a983b32b8e0948be47bc3b29d0))
* **doctor:** flag an unsafe gitleaks overlay on hosts with no sessions to scan ([#713](https://github.com/funkadelic/claude-nomad/issues/713)) ([532e637](https://github.com/funkadelic/claude-nomad/commit/532e637c004e5a5c7cb625d70b6e520d3ece487d))
* **doctor:** show the ignored gitleaks overlay notice once ([#716](https://github.com/funkadelic/claude-nomad/issues/716)) ([b4d6a7a](https://github.com/funkadelic/claude-nomad/commit/b4d6a7aa221d580fde60c8eb0e45cf8e80256a34))
* **push:** stop a gitleaks overlay from hiding real secrets ([#710](https://github.com/funkadelic/claude-nomad/issues/710)) ([ec4962e](https://github.com/funkadelic/claude-nomad/commit/ec4962e0084c8961cef2e39f91fce5842ebc36dc))
* **push:** stop a gitleaks overlay from replacing or switching off built-in rules ([#715](https://github.com/funkadelic/claude-nomad/issues/715)) ([7cdbfb8](https://github.com/funkadelic/claude-nomad/commit/7cdbfb8bcdefe97ee33ec03c4ca2a64568527430))
* **redact:** stop a gitleaks overlay from hiding secrets from Redact ([#714](https://github.com/funkadelic/claude-nomad/issues/714)) ([0769ccc](https://github.com/funkadelic/claude-nomad/commit/0769ccc27e3eb75aae38e3a24767e3ce644abd5e))
* **redact:** stop rewriting Claude Code beta flags when you use a gitleaks overlay ([#709](https://github.com/funkadelic/claude-nomad/issues/709)) ([38fad44](https://github.com/funkadelic/claude-nomad/commit/38fad4444dfd66320bbd659b7a9589c614202c70))
* **settings:** catch new settings fields at any depth ([#718](https://github.com/funkadelic/claude-nomad/issues/718)) ([86c7de4](https://github.com/funkadelic/claude-nomad/commit/86c7de4977d9e4d5f97ca53ab44fa1441a2be1fa))
* **settings:** stop pull overwriting items added to a settings list ([#719](https://github.com/funkadelic/claude-nomad/issues/719)) ([f59aace](https://github.com/funkadelic/claude-nomad/commit/f59aace47b9f6f05fadfb847ac935c36ff67823e))
* **settings:** stop setting names from printing terminal control characters ([#720](https://github.com/funkadelic/claude-nomad/issues/720)) ([cfb9479](https://github.com/funkadelic/claude-nomad/commit/cfb94798c44df88125f4a08050bab55c7a26ab65))
* show leak findings on large pushes instead of "scan failed" ([#707](https://github.com/funkadelic/claude-nomad/issues/707)) ([5509d85](https://github.com/funkadelic/claude-nomad/commit/5509d850143b52819fb915b52190f53362443b76))


### Changed

* add weekly check for removable overrides ([#697](https://github.com/funkadelic/claude-nomad/issues/697)) ([f1a6772](https://github.com/funkadelic/claude-nomad/commit/f1a6772d6828d1e0459f251c1d1ea0e81718a438))
* auto-merge Dependabot PRs with the App token so release-please runs ([82dee39](https://github.com/funkadelic/claude-nomad/commit/82dee39d49fc0386a24074cf76e758c84347793f))
* let auto-merged Dependabot updates reach the release PR ([#702](https://github.com/funkadelic/claude-nomad/issues/702)) ([82dee39](https://github.com/funkadelic/claude-nomad/commit/82dee39d49fc0386a24074cf76e758c84347793f))
* **settings:** check each pull-guard entry once ([#711](https://github.com/funkadelic/claude-nomad/issues/711)) ([1fe0eb9](https://github.com/funkadelic/claude-nomad/commit/1fe0eb9f3e91a98eb0e3a8779f77b7376a53e064))
* **settings:** partition guard entries in one pass and reuse asPlainObject ([1fe0eb9](https://github.com/funkadelic/claude-nomad/commit/1fe0eb9f3e91a98eb0e3a8779f77b7376a53e064))


### Documentation

* fix the example gitleaks overlay and list its checks ([#712](https://github.com/funkadelic/claude-nomad/issues/712)) ([093a7d3](https://github.com/funkadelic/claude-nomad/commit/093a7d37ab87891488c12b207790ee90cae56be6))


### Dependencies

* bump amannn/action-semantic-pull-request from 6.1.1 to 6.1.2 in the actions group ([#704](https://github.com/funkadelic/claude-nomad/issues/704)) ([ec5121d](https://github.com/funkadelic/claude-nomad/commit/ec5121dded10a5921436399e7cbc4081767dea1e))
* bump astro from 7.4.2 to 7.4.12 in /docs-site ([#701](https://github.com/funkadelic/claude-nomad/issues/701)) ([4f036e5](https://github.com/funkadelic/claude-nomad/commit/4f036e5e8af2bd95acf81e663146f7094cd8854c))
* bump the actions group across 1 directory with 3 updates ([#700](https://github.com/funkadelic/claude-nomad/issues/700)) ([d9774fc](https://github.com/funkadelic/claude-nomad/commit/d9774fc1ca9dc80b5e4d7880c897be5faa8e66b5))
* bump the dev-dependencies group across 1 directory with 2 updates ([#705](https://github.com/funkadelic/claude-nomad/issues/705)) ([274fa74](https://github.com/funkadelic/claude-nomad/commit/274fa742f25d095411dcaa36685684452c038b41))
* bump the dev-dependencies group with 4 updates ([#699](https://github.com/funkadelic/claude-nomad/issues/699)) ([b3315c5](https://github.com/funkadelic/claude-nomad/commit/b3315c5d9ba5b3de359d758799fcc8583824ec89))

## [0.69.9](https://github.com/funkadelic/claude-nomad/compare/v0.69.8...v0.69.9) (2026-11-04)


### What's new

* No changes to how claude-nomad works. This release updates the tools used to build and test it, including a security fix for a package the Markdown linter uses. That package is not part of what `nomad update` installs.


### Fixed

* **deps:** override re2js to ^2.8.7 for lookbehind DoS advisory ([#696](https://github.com/funkadelic/claude-nomad/issues/696)) ([7373f1e](https://github.com/funkadelic/claude-nomad/commit/7373f1e37767212cc3053c26d2f38f8a99b0e5a7))


### Dependencies

* bump postcss-selector-parser from 6.1.4 to 6.1.5 in /docs-site ([#692](https://github.com/funkadelic/claude-nomad/issues/692)) ([c3632b1](https://github.com/funkadelic/claude-nomad/commit/c3632b1d968ce2cea4a1da701bf9d25199cfbeba))
* bump SonarSource/sonarqube-scan-action from 8.3.0 to 8.4.0 in the actions group ([#695](https://github.com/funkadelic/claude-nomad/issues/695)) ([3cc8222](https://github.com/funkadelic/claude-nomad/commit/3cc8222e82cca42cf1075095116ecc06abcbca6a))
* bump the actions group with 2 updates ([#689](https://github.com/funkadelic/claude-nomad/issues/689)) ([a3a4e51](https://github.com/funkadelic/claude-nomad/commit/a3a4e51e1dbe59c9154a20d3cd983beccfc5b898))
* bump the astro group in /docs-site with 2 updates ([#693](https://github.com/funkadelic/claude-nomad/issues/693)) ([351f957](https://github.com/funkadelic/claude-nomad/commit/351f957c3ac8a2e1d73726be2f56f00a694f2dcc))
* bump the dev-dependencies group across 1 directory with 5 updates ([#690](https://github.com/funkadelic/claude-nomad/issues/690)) ([a072cd4](https://github.com/funkadelic/claude-nomad/commit/a072cd4988081ab4df711a545ea150ecb6c2d6b2))
* bump typescript-eslint from 8.72.0 to 8.72.1 in the dev-dependencies group ([#694](https://github.com/funkadelic/claude-nomad/issues/694)) ([3510ff8](https://github.com/funkadelic/claude-nomad/commit/3510ff82ac5a94aa25c0bac9abb4ba4f3bf90a07))

## [0.69.8](https://github.com/funkadelic/claude-nomad/compare/v0.69.7...v0.69.8) (2026-10-23)


### Changed

* **dependabot:** route vitest and stryker minors through dev-dependencies ([#682](https://github.com/funkadelic/claude-nomad/issues/682)) ([868c3fa](https://github.com/funkadelic/claude-nomad/commit/868c3fa00fcb506c4e99b77f6d398ef85ccfc6a9))


### Dependencies

* bump astro from 7.3.8 to 7.4.0 in /docs-site in the astro group ([#684](https://github.com/funkadelic/claude-nomad/issues/684)) ([fa120b8](https://github.com/funkadelic/claude-nomad/commit/fa120b81a1c037d84e263812a8a598655bc22aac))
* bump eslint from 10.12.0 to 10.13.0 in the dev-dependencies group across 1 directory ([#685](https://github.com/funkadelic/claude-nomad/issues/685)) ([07036f1](https://github.com/funkadelic/claude-nomad/commit/07036f19cf0b0deacff16b5b4f3f673133529f98))
* bump stryker to 10.1.1 ([#686](https://github.com/funkadelic/claude-nomad/issues/686)) ([d58a177](https://github.com/funkadelic/claude-nomad/commit/d58a177c2c1a8c5f843473824c10e246b70b8a7f))

## [0.69.7](https://github.com/funkadelic/claude-nomad/compare/v0.69.6...v0.69.7) (2026-10-20)


### What's new

* `nomad init` no longer crashes on Node.js 24.22 or newer, or on Node.js 26, when it copies your existing `~/.claude` folders into a new sync repo. If `init` failed for you with "Target already exists", upgrade with `nomad update` and run it again.
* claude-nomad is now tested on Node.js 26 as well as 22 and 24.


### Fixed

* **init:** snapshot copy no longer fails on Node 24.22+ ([#678](https://github.com/funkadelic/claude-nomad/issues/678)) ([020d1eb](https://github.com/funkadelic/claude-nomad/commit/020d1eb2e9a1e1f0b3d5a98259353a7e7166179a))


### Changed

* test on Node 26 ([#679](https://github.com/funkadelic/claude-nomad/issues/679)) ([f309b2a](https://github.com/funkadelic/claude-nomad/commit/f309b2adf11d65ff2612d3eab397812c434feed7))


### Testing

* cover hook classifier edge cases and fix mutation testing docs ([#666](https://github.com/funkadelic/claude-nomad/issues/666)) ([0b171a6](https://github.com/funkadelic/claude-nomad/commit/0b171a66c3d8345530788a009a83f9385d6a7603))


### Dependencies

* bump starlight-links-validator from 0.26.0 to 0.27.0 in /docs-site in the dev-dependencies group across 1 directory ([#674](https://github.com/funkadelic/claude-nomad/issues/674)) ([6d27e07](https://github.com/funkadelic/claude-nomad/commit/6d27e074ecff93641c2a32ded697f032dd026e42))
* bump the actions group across 1 directory with 3 updates ([#671](https://github.com/funkadelic/claude-nomad/issues/671)) ([2bc3d2b](https://github.com/funkadelic/claude-nomad/commit/2bc3d2b412e8144f26158b78a0a3031afcfd7b12))
* bump the actions group across 1 directory with 3 updates ([#681](https://github.com/funkadelic/claude-nomad/issues/681)) ([0db0fc3](https://github.com/funkadelic/claude-nomad/commit/0db0fc350ffcc4ac91680b9a257fc13c7762c881))
* bump the astro group in /docs-site with 2 updates ([#670](https://github.com/funkadelic/claude-nomad/issues/670)) ([d0d3df0](https://github.com/funkadelic/claude-nomad/commit/d0d3df08020864bb3a2880b5e787bb280a5da171))
* bump the astro group in /docs-site with 2 updates ([#676](https://github.com/funkadelic/claude-nomad/issues/676)) ([162bada](https://github.com/funkadelic/claude-nomad/commit/162bada571cca524f7c9824991fe8b43ccec2e32))
* bump the dev-dependencies group across 1 directory with 4 updates ([#677](https://github.com/funkadelic/claude-nomad/issues/677)) ([3e40990](https://github.com/funkadelic/claude-nomad/commit/3e4099028ddc61594bb14e3510676206b98183dc))
* bump the dev-dependencies group across 1 directory with 5 updates ([#668](https://github.com/funkadelic/claude-nomad/issues/668)) ([2946e81](https://github.com/funkadelic/claude-nomad/commit/2946e8142e732cb42e8666e55b20ce824a1fc1c7))
* override markdown-it to 15.0.3 ([#680](https://github.com/funkadelic/claude-nomad/issues/680)) ([b18a4fc](https://github.com/funkadelic/claude-nomad/commit/b18a4fc9f04e04010deaed4ca150b821d7e70add))

## [0.69.6](https://github.com/funkadelic/claude-nomad/compare/v0.69.5...v0.69.6) (2026-10-07)


### Changed

* **codecov:** drop the flags table from the PR comment ([#661](https://github.com/funkadelic/claude-nomad/issues/661)) ([a750e88](https://github.com/funkadelic/claude-nomad/commit/a750e880cb1dc7c3562f58d7402c33f1f133a283))
* **docs-check:** stop cancelling a running docs-sync job ([#648](https://github.com/funkadelic/claude-nomad/issues/648)) ([d9f3a61](https://github.com/funkadelic/claude-nomad/commit/d9f3a6161bc982891f1f4f3189b5517c418276ee))


### Testing

* fail when a --autostash pull skips the conflict check ([#662](https://github.com/funkadelic/claude-nomad/issues/662)) ([12dc459](https://github.com/funkadelic/claude-nomad/commit/12dc459eb998c379767c0f958676fd1ed87e0dd7))
* give the multi-host sync flows a 60s timeout ([#663](https://github.com/funkadelic/claude-nomad/issues/663)) ([988da7f](https://github.com/funkadelic/claude-nomad/commit/988da7f76772033cff200a545a1fbd8b8023e54b))


### Dependencies

* bump devalue from 5.9.2 to 5.9.4 in /docs-site ([#656](https://github.com/funkadelic/claude-nomad/issues/656)) ([56c01f0](https://github.com/funkadelic/claude-nomad/commit/56c01f00b9959dfa85d1d00a06d97abade1cd585))
* bump sharp from 0.35.4 to 0.35.5 in /docs-site ([#654](https://github.com/funkadelic/claude-nomad/issues/654)) ([9b105fd](https://github.com/funkadelic/claude-nomad/commit/9b105fd0055930fb6c285d8a17f38a024ac07a2e))
* bump shell-quote from 1.10.0 to 1.12.0 ([#665](https://github.com/funkadelic/claude-nomad/issues/665)) ([ac029b7](https://github.com/funkadelic/claude-nomad/commit/ac029b70324f31ce6d17dc57272be11c51a19748))
* bump smol-toml from 1.8.0 to 1.9.0 ([#664](https://github.com/funkadelic/claude-nomad/issues/664)) ([aa4f454](https://github.com/funkadelic/claude-nomad/commit/aa4f454d6c4f39dba50852961d9d0356fa84e4a4))
* bump smol-toml from 1.8.0 to 1.9.0 in /docs-site ([#659](https://github.com/funkadelic/claude-nomad/issues/659)) ([ab43bda](https://github.com/funkadelic/claude-nomad/commit/ab43bda82710a2586dd236f88ea749f8313d893b))
* bump source-map-js from 1.2.1 to 1.2.2 ([#660](https://github.com/funkadelic/claude-nomad/issues/660)) ([0ab5a3b](https://github.com/funkadelic/claude-nomad/commit/0ab5a3bc314c3310fba729d7d549dd50ff9dcf13))
* bump source-map-js from 1.2.1 to 1.2.2 in /docs-site ([#658](https://github.com/funkadelic/claude-nomad/issues/658)) ([216330b](https://github.com/funkadelic/claude-nomad/commit/216330b85a6d33aa0ec71cd9ace28e0eb4524b6b))
* bump the actions group across 1 directory with 3 updates ([#655](https://github.com/funkadelic/claude-nomad/issues/655)) ([6ef22c4](https://github.com/funkadelic/claude-nomad/commit/6ef22c4944130f4c5bee3b958834829f2be3c030))
* bump the astro group in /docs-site with 2 updates ([#644](https://github.com/funkadelic/claude-nomad/issues/644)) ([d7ba50a](https://github.com/funkadelic/claude-nomad/commit/d7ba50a13d1b303ceb44f720b8d14a7f2d285747))
* bump the astro group in /docs-site with 2 updates ([#653](https://github.com/funkadelic/claude-nomad/issues/653)) ([47dd484](https://github.com/funkadelic/claude-nomad/commit/47dd48475d7750a1ce2b0804a7d4c525040a4e73))
* bump the dev-dependencies group across 1 directory with 5 updates ([#657](https://github.com/funkadelic/claude-nomad/issues/657)) ([ec58e92](https://github.com/funkadelic/claude-nomad/commit/ec58e92a0d46b722ef7e830d2376fc1e90515ded))
* bump the dev-dependencies group across 1 directory with 7 updates ([#645](https://github.com/funkadelic/claude-nomad/issues/645)) ([e07db28](https://github.com/funkadelic/claude-nomad/commit/e07db28b35d22b57d0049bcad0b3133b774508b9))
* bump undici from 8.10.0 to 8.11.2 in /docs-site ([#646](https://github.com/funkadelic/claude-nomad/issues/646)) ([b36cd9c](https://github.com/funkadelic/claude-nomad/commit/b36cd9cb56233e14c26719da1fe207b920a7765d))

## [0.69.5](https://github.com/funkadelic/claude-nomad/compare/v0.69.4...v0.69.5) (2026-09-25)


### What's new

* On native Windows, `nomad doctor` now lists a shared folder you have not published yet, and the `nomad adopt` command to share it, without `--verbose`.
* `nomad diff` and `nomad pull --dry-run` now say your local copy will be backed up when you pull, instead of naming a backup folder that does not exist yet.


### Fixed

* **doctor:** show unpublished shared folders without --verbose ([#642](https://github.com/funkadelic/claude-nomad/issues/642)) ([7128c4b](https://github.com/funkadelic/claude-nomad/commit/7128c4ba42768b6b6ca92ac56b5d783e487ae9f8))
* **extras:** stop previews naming a backup path they never write ([#641](https://github.com/funkadelic/claude-nomad/issues/641)) ([20cc9e7](https://github.com/funkadelic/claude-nomad/commit/20cc9e7830440373bd8e830b506f803c8ba00e24))


### Changed

* pass the app token's client-id instead of the deprecated app-id ([#639](https://github.com/funkadelic/claude-nomad/issues/639)) ([5e81d04](https://github.com/funkadelic/claude-nomad/commit/5e81d042a18cde889787ae50c263aca065225c41))

## [0.69.4](https://github.com/funkadelic/claude-nomad/compare/v0.69.3...v0.69.4) (2026-09-24)


### What's new

* `nomad pull` no longer overwrites a hook you added on this machine when your sync repo already has hooks. It stops, names the hook, and leaves `~/.claude/settings.json` as it is. Run `nomad capture-settings` to save the hook to your repo, or add `--host` to keep it on this machine only.
* When another machine removes a hook from your repo, `nomad pull` now names it as it deletes it, and your settings from before the pull stay in `~/.cache/claude-nomad/backup/`.
* `nomad init` and `nomad doctor` no longer treat a remote on another host as a GitHub repo just because its address mentions github.com.
* On native Windows (PowerShell, cmd, or Git Bash; WSL2 behaves like Linux and is not affected), `nomad pull` now warns when a file nomad never syncs is tracked in your sync repo and has turned into a broken link.


### Fixed

* **init:** only treat a remote as GitHub when github.com is its host ([#631](https://github.com/funkadelic/claude-nomad/issues/631)) ([ed0301a](https://github.com/funkadelic/claude-nomad/commit/ed0301ac2c63426d0bf954cfa58cdb7049d100b4))
* **pull:** stop overwriting a hook you added locally ([#638](https://github.com/funkadelic/claude-nomad/issues/638)) ([59ea891](https://github.com/funkadelic/claude-nomad/commit/59ea89103376c402604cda3efc0c5e1e844ea5cd))
* **pull:** warn on Windows when a never-sync file in the repo becomes a broken link ([#635](https://github.com/funkadelic/claude-nomad/issues/635)) ([312d6b9](https://github.com/funkadelic/claude-nomad/commit/312d6b945cafd0d4ba6e1c509f0bf251c50c2692))


### Changed

* **dependabot:** group action bumps and add a release cooldown ([#627](https://github.com/funkadelic/claude-nomad/issues/627)) ([eefdf06](https://github.com/funkadelic/claude-nomad/commit/eefdf0641cd14ad7339ecfeb4b270a78b25b08df))
* move the TTY check and the manifest store out of the push command ([#633](https://github.com/funkadelic/claude-nomad/issues/633)) ([50584df](https://github.com/funkadelic/claude-nomad/commit/50584df68f609dd84c295f21cea22dbe56b157a5))
* publish a test-count badge from main ([#637](https://github.com/funkadelic/claude-nomad/issues/637)) ([7cd6f1d](https://github.com/funkadelic/claude-nomad/commit/7cd6f1d7750a4c2fb3e080feb87aaede939b7c1c))
* **sync:** move settings drift helpers into sync ([#634](https://github.com/funkadelic/claude-nomad/issues/634)) ([3462c6f](https://github.com/funkadelic/claude-nomad/commit/3462c6f4e3b919b8dd7ec6225ae1ac62f87a901b))


### Testing

* cover the defensive fault-handling branches ([#636](https://github.com/funkadelic/claude-nomad/issues/636)) ([b187ef5](https://github.com/funkadelic/claude-nomad/commit/b187ef5763e8ce2e97f6cae1c35cd526699cea0f))
* pin the home preflight, crash redaction and spinner worker path ([#632](https://github.com/funkadelic/claude-nomad/issues/632)) ([6ad01cd](https://github.com/funkadelic/claude-nomad/commit/6ad01cdf3260a2867a3b2b690a81142d0398bcb0))


### Dependencies

* bump @astrojs/starlight from 0.42.0 to 0.42.1 in /docs-site in the prod-dependencies group across 1 directory ([#626](https://github.com/funkadelic/claude-nomad/issues/626)) ([6f8a2dc](https://github.com/funkadelic/claude-nomad/commit/6f8a2dcc0d189c6358b6def2b5ba0b61e0bbbcc2))
* bump astro from 7.3.2 to 7.3.3 in /docs-site in the astro group ([#624](https://github.com/funkadelic/claude-nomad/issues/624)) ([ff34642](https://github.com/funkadelic/claude-nomad/commit/ff3464207ee8686728bccfa8684f520a91a028ba))
* bump starlight-llms-txt from 0.11.0 to 0.12.0 in /docs-site in the dev-dependencies group across 1 directory ([#625](https://github.com/funkadelic/claude-nomad/issues/625)) ([ca728a4](https://github.com/funkadelic/claude-nomad/commit/ca728a42fdcce079656a1fcc8da29609cfa70909))
* bump the actions group across 1 directory with 4 updates ([#630](https://github.com/funkadelic/claude-nomad/issues/630)) ([8b10d51](https://github.com/funkadelic/claude-nomad/commit/8b10d5150b205348604a3fbcd785bb6da8f3ef7b))
* bump the dev-dependencies group across 1 directory with 5 updates ([#629](https://github.com/funkadelic/claude-nomad/issues/629)) ([dd8aa58](https://github.com/funkadelic/claude-nomad/commit/dd8aa58dd08de0e0a0106ea0e147809ac6d02d5a))

## [0.69.3](https://github.com/funkadelic/claude-nomad/compare/v0.69.2...v0.69.3) (2026-09-19)


### What's new

A quick follow-up to 0.69.2 for a recent change in Claude Code.

* Claude Code 2.1.275 and later copy the skills enabled on your claude.ai account into `~/.claude/skills/synced/`, and can also create `skills/.trash/` and `skills/.staging/` next to it. nomad now leaves all three folders alone: `nomad push` no longer copies them into your sync repo and removes any copy an earlier push left there, `nomad pull` never touches them, and `nomad doctor` stops listing their files as out of sync.
* To stop Claude Code syncing those skills at all, set `"syncClaudeAiSkills": false` in `~/.claude/settings.json` (on a synced machine, put it in your base or host settings file in the sync repo instead).


### Fixed

* **skills:** also skip Claude Code's skills .trash and .staging folders ([#618](https://github.com/funkadelic/claude-nomad/issues/618)) ([fbb9eb1](https://github.com/funkadelic/claude-nomad/commit/fbb9eb173842598f6aaf1be387bc73fffc1cb43f))
* **skills:** stop syncing Claude Code's skills/synced folder ([#616](https://github.com/funkadelic/claude-nomad/issues/616)) ([59618dc](https://github.com/funkadelic/claude-nomad/commit/59618dcc25333b4bed2a7a1da73167d1be5dd660))

## [0.69.2](https://github.com/funkadelic/claude-nomad/compare/v0.69.1...v0.69.2) (2026-09-19)


### What's new

**On native Windows (PowerShell, cmd, or Git Bash).** WSL2 behaves like Linux, so these do not apply to it.

* `nomad allow`, and choosing Allow when `nomad push` finds a possible secret, no longer add a duplicate line to a `.gitleaksignore` saved with Windows line endings.
* The cleanup commands `nomad eject` prints now use forward slashes, so you can paste them into Git Bash as they are.

**On every platform**

* `nomad pull` no longer overwrites a setting you changed on this machine but haven't saved to your sync repo. It stops, names each one, and tells you to save it with `nomad capture-settings` or delete it. `nomad sync` and `nomad pull --dry-run` flag the same settings.
* When a setting is removed from your sync repo, whether you removed it or another machine did, a pull removes it here too, but only if you haven't edited it on this machine. The pull names each setting it removes, `nomad doctor` warns about them beforehand, and the settings file from before the pull is kept in `~/.cache/claude-nomad/backup/`.
* Settings that can hold a secret, such as `env` or `apiKeyHelper`, are never printed, so a pull can't list them. When it replaces some that your sync repo doesn't track, it now tells you how many. Keep values like these in `~/.claude/settings.local.json`, which nomad never touches.
* `nomad eject` now also deletes the records nomad keeps about this machine, so setting nomad up here again starts fresh.


### Fixed

* **eject:** forget this machine's sync records ([#615](https://github.com/funkadelic/claude-nomad/issues/615)) ([899abd8](https://github.com/funkadelic/claude-nomad/commit/899abd82b2ffd1acd3f6faf36d8e1d26402eb6c7))
* **pull:** keep a setting you changed when the repo drops it ([#614](https://github.com/funkadelic/claude-nomad/issues/614)) ([f60cc98](https://github.com/funkadelic/claude-nomad/commit/f60cc98989296938f560db58cd05950280f335c7))
* **pull:** name the settings a pull removes ([#613](https://github.com/funkadelic/claude-nomad/issues/613)) ([8266fc9](https://github.com/funkadelic/claude-nomad/commit/8266fc90a19e3119782354751c8e1ee9c225e6b2))
* **pull:** stop overwriting settings you have not saved to the repo ([#606](https://github.com/funkadelic/claude-nomad/issues/606)) ([160abba](https://github.com/funkadelic/claude-nomad/commit/160abbaa10766786b58f3a73906fd2feb6c6e097))
* **pull:** stop refusing a setting you removed from the repo ([#612](https://github.com/funkadelic/claude-nomad/issues/612)) ([d7d620c](https://github.com/funkadelic/claude-nomad/commit/d7d620cf25534aa0d4d65afe0fcbd834d35b7c50))
* **pull:** warn before replacing a credential setting not in the repo ([#610](https://github.com/funkadelic/claude-nomad/issues/610)) ([db739f5](https://github.com/funkadelic/claude-nomad/commit/db739f510ac7a8fde6c7139f0ea00a22cf3c4aec))
* **redact:** stop adding duplicate lines to a Windows-style .gitleaksignore ([#609](https://github.com/funkadelic/claude-nomad/issues/609)) ([07152de](https://github.com/funkadelic/claude-nomad/commit/07152de8c26b31ee2ce93a45b1c5ef948e83b558))
* **redact:** stop re-appending a fingerprint to a CRLF .gitleaksignore ([07152de](https://github.com/funkadelic/claude-nomad/commit/07152de8c26b31ee2ce93a45b1c5ef948e83b558))


### Changed

* split four oversized source files ([#608](https://github.com/funkadelic/claude-nomad/issues/608)) ([8a08ba7](https://github.com/funkadelic/claude-nomad/commit/8a08ba7d27cfb0dab9a7d9c89b69872c13d200c9))


### Dependencies

* bump devalue from 5.8.1 to 5.9.2 in /docs-site ([#611](https://github.com/funkadelic/claude-nomad/issues/611)) ([ad47cbc](https://github.com/funkadelic/claude-nomad/commit/ad47cbcf98ee7cf85628e741b834487ce806cf37))

## [0.69.1](https://github.com/funkadelic/claude-nomad/compare/v0.69.0...v0.69.1) (2026-09-15)


### What's new

* `nomad push` refuses to sync files it does not recognize. That message used to name a source
  file inside the tool, which is no help if you installed from npm. It now tells you to add the
  folder to `sharedDirs` in your `path-map.json`.
* The summary `nomad push` prints was leaving things out. Changes to your `path-map.json`, and to
  any folder you added through `sharedDirs`, were going up without being listed. Both now appear
  alongside the rest of your global config.


### Fixed

* **push:** list path-map.json and sharedDirs changes in the push summary ([#605](https://github.com/funkadelic/claude-nomad/issues/605)) ([b5ea573](https://github.com/funkadelic/claude-nomad/commit/b5ea573863ae10d895f2fbb24236de227251b282))
* **push:** suggest sharedDirs when push refuses an unsynced file ([#604](https://github.com/funkadelic/claude-nomad/issues/604)) ([ff5e263](https://github.com/funkadelic/claude-nomad/commit/ff5e26321cb8cae7e61c52a12dd4228e27cc78b0))


### Changed

* add a prose check and tighten the docs ([#599](https://github.com/funkadelic/claude-nomad/issues/599)) ([2753d11](https://github.com/funkadelic/claude-nomad/commit/2753d1156a9a7a8a59235bfcab7e623489185258))


### Dependencies

* bump astro from 7.3.1 to 7.3.2 in /docs-site in the astro group ([#603](https://github.com/funkadelic/claude-nomad/issues/603)) ([8f413ea](https://github.com/funkadelic/claude-nomad/commit/8f413eac62554a7310e0271dce987a0f0376f50d))
* bump the codeql-action group across 1 directory with 2 updates ([#602](https://github.com/funkadelic/claude-nomad/issues/602)) ([22f51e6](https://github.com/funkadelic/claude-nomad/commit/22f51e63db6a77b66fa455986e797498dae29870))
* bump the dev-dependencies group across 1 directory with 3 updates ([#601](https://github.com/funkadelic/claude-nomad/issues/601)) ([9a0bdf6](https://github.com/funkadelic/claude-nomad/commit/9a0bdf61c295e7c7bd19874f27b323338a34e2d9))

## [0.69.0](https://github.com/funkadelic/claude-nomad/compare/v0.68.0...v0.69.0) (2026-09-11)


### What's new

* `nomad pull` was deleting hooks it should have left alone. It reads each hook command to work
  out whether GSD installed it or you wrote it, and several ways of writing that command led it
  to the wrong answer, so hooks from either side could vanish with nothing printed to say so.
  Reinstall a hook you lost this way and it stays put now.
* `nomad doctor` had two problems of its own. It warned that a script pointed at a missing file
  when the only mention of that file sat inside quotes, and on a script containing an unmatched
  quote it stopped partway through the check.
* `nomad update` now ends with a link to the release notes for the version you ended up on,
  whether the update moved you forward or you were already current.


### Added

* **update:** link to the release notes for the version you land on ([#598](https://github.com/funkadelic/claude-nomad/issues/598)) ([798aa5f](https://github.com/funkadelic/claude-nomad/commit/798aa5f55e7181161b827ec4c788f7a21fdea04b))


### Fixed

* **deps:** force smol-toml to a patched version via an npm override ([#593](https://github.com/funkadelic/claude-nomad/issues/593)) ([40c3382](https://github.com/funkadelic/claude-nomad/commit/40c3382a28d446045677f251bc2d5d318c0eb40b))
* keep hooks you wrote and stop doctor from hanging ([#597](https://github.com/funkadelic/claude-nomad/issues/597)) ([284d6c6](https://github.com/funkadelic/claude-nomad/commit/284d6c6ffe909aed15fbca803183b6aae12843af))
* **sync:** recognize more ways a gsd hook command can be written ([#595](https://github.com/funkadelic/claude-nomad/issues/595)) ([41e283b](https://github.com/funkadelic/claude-nomad/commit/41e283b216dc378347e09530597e4b5eb2143fe4))
* **sync:** stop pull from deleting gsd hooks ([#594](https://github.com/funkadelic/claude-nomad/issues/594)) ([36b3b6b](https://github.com/funkadelic/claude-nomad/commit/36b3b6b66d5999888748a5934c5563cb4172fb31))
* **sync:** stop pull from deleting hooks that run through env ([#596](https://github.com/funkadelic/claude-nomad/issues/596)) ([eee6161](https://github.com/funkadelic/claude-nomad/commit/eee61615712c3a52c39ed86963e8997436ca57f9))


### Changed

* **cli:** move the argv dispatch layer into src/cli/ ([#586](https://github.com/funkadelic/claude-nomad/issues/586)) ([bf3c219](https://github.com/funkadelic/claude-nomad/commit/bf3c219a8196c16314861ef6f02a292d4451e044))
* **commands:** move the remaining commands into src/commands/ ([#569](https://github.com/funkadelic/claude-nomad/issues/569)) ([724c17b](https://github.com/funkadelic/claude-nomad/commit/724c17b363d01241d5914fbfa90e614b8e8cb06f))
* **core:** move the core domain into src/core/ ([#582](https://github.com/funkadelic/claude-nomad/issues/582)) ([7c4fcd2](https://github.com/funkadelic/claude-nomad/commit/7c4fcd2491b2ba767f01685cf57e320fb9782179))
* **dependabot:** group peer-locked dependency updates into single PRs ([#589](https://github.com/funkadelic/claude-nomad/issues/589)) ([abe7693](https://github.com/funkadelic/claude-nomad/commit/abe7693a6c5bea217cded519de75a8249fef2f22))
* **dependabot:** group peer-locked vitest and astro updates into single PRs ([abe7693](https://github.com/funkadelic/claude-nomad/commit/abe7693a6c5bea217cded519de75a8249fef2f22))
* **doctor:** move the doctor domain into src/commands/doctor/ ([#564](https://github.com/funkadelic/claude-nomad/issues/564)) ([9da4f6c](https://github.com/funkadelic/claude-nomad/commit/9da4f6c9a28527b3bc91ba815bae412baf122f8a))
* keep the core modules from importing the command layer ([#584](https://github.com/funkadelic/claude-nomad/issues/584)) ([fa9e53e](https://github.com/funkadelic/claude-nomad/commit/fa9e53e77e10f60b7b0c98026c3f32a2e253eddc))
* **pull:** move the pull domain into src/commands/pull/ ([#568](https://github.com/funkadelic/claude-nomad/issues/568)) ([f7872c5](https://github.com/funkadelic/claude-nomad/commit/f7872c5c6389a24716b93f1bb30f1ef79e8dbd8d))
* **push:** move the push domain into src/commands/push/ ([#566](https://github.com/funkadelic/claude-nomad/issues/566)) ([04233f5](https://github.com/funkadelic/claude-nomad/commit/04233f5c40282fcacc091cc56212b5eb023d0c99))
* **render:** move the render domain into src/render/ ([#577](https://github.com/funkadelic/claude-nomad/issues/577)) ([d1615ad](https://github.com/funkadelic/claude-nomad/commit/d1615adc3ccb1e05bd046cdcb5b7a5f46f535d26))
* **sync:** move the sync domain into src/sync/ ([#578](https://github.com/funkadelic/claude-nomad/issues/578)) ([9d23ce5](https://github.com/funkadelic/claude-nomad/commit/9d23ce5c9574e679dfb0788c953ad3dcaa282f67))
* **test:** move the cross-domain tests into src/integration/ ([#587](https://github.com/funkadelic/claude-nomad/issues/587)) ([77ceb89](https://github.com/funkadelic/claude-nomad/commit/77ceb89ad081c8579fca6d1edf8f86a8f64489b3))


### Documentation

* point module cross-references at their relocated paths ([#567](https://github.com/funkadelic/claude-nomad/issues/567)) ([2b63d08](https://github.com/funkadelic/claude-nomad/commit/2b63d085b72677f67c2d306c8897d8c8262eae43))
* point the contributing guide and docs site at the real module paths ([0bcfe09](https://github.com/funkadelic/claude-nomad/commit/0bcfe09cea123f6509f92ba0ede1f01ae9d12d89))
* **stryker:** note that mutation testing is broken under vitest 5 ([#592](https://github.com/funkadelic/claude-nomad/issues/592)) ([30ea308](https://github.com/funkadelic/claude-nomad/commit/30ea30833811496bd5c0f21757c3a924af12d272))


### Dependencies

* bump @astrojs/starlight and starlight-links-validator in /docs-site ([#591](https://github.com/funkadelic/claude-nomad/issues/591)) ([49579a2](https://github.com/funkadelic/claude-nomad/commit/49579a242445d53010a297737f8a53c60c648849))
* bump actions/deploy-pages from 5.0.0 to 5.0.1 ([#573](https://github.com/funkadelic/claude-nomad/issues/573)) ([6882748](https://github.com/funkadelic/claude-nomad/commit/6882748c8fceb563cb7c7f449863421999e99bb3))
* bump astro from 7.2.9 to 7.3.1 in /docs-site ([#576](https://github.com/funkadelic/claude-nomad/issues/576)) ([6e9de39](https://github.com/funkadelic/claude-nomad/commit/6e9de39b49aed8b6d5b9c003d3fe82fffa989e6c))
* bump js-yaml from 4.3.1 to 4.3.2 ([#581](https://github.com/funkadelic/claude-nomad/issues/581)) ([c8ab3b7](https://github.com/funkadelic/claude-nomad/commit/c8ab3b7b401b54471eb19564ab1c841dd9e744f7))
* bump js-yaml from 4.3.1 to 4.3.2 in /docs-site ([#580](https://github.com/funkadelic/claude-nomad/issues/580)) ([6eaaa7c](https://github.com/funkadelic/claude-nomad/commit/6eaaa7c111a44d99dafa8a1a9d817f43a491e654))
* bump smol-toml from 1.7.0 to 1.8.0 in /docs-site ([#585](https://github.com/funkadelic/claude-nomad/issues/585)) ([30a4414](https://github.com/funkadelic/claude-nomad/commit/30a44143291e3bd0e30a7a5c0770bff189bc4dda))
* bump svgo from 4.0.2 to 4.1.0 in /docs-site ([#579](https://github.com/funkadelic/claude-nomad/issues/579)) ([2d6b60a](https://github.com/funkadelic/claude-nomad/commit/2d6b60a3486079d0ca6fdbbff9a5f45100602a0d))
* bump the dev-dependencies group across 1 directory with 4 updates ([#583](https://github.com/funkadelic/claude-nomad/issues/583)) ([823a1eb](https://github.com/funkadelic/claude-nomad/commit/823a1eb0747982f63d446247bac56f4e1bb8f098))
* bump vitest and @vitest/coverage-v8 from 4.1.11 to 5.0.0 in the vitest group ([#590](https://github.com/funkadelic/claude-nomad/issues/590)) ([8c24023](https://github.com/funkadelic/claude-nomad/commit/8c24023ef599ba8fe34a097e7d283620d1a558f4))

## [0.68.0](https://github.com/funkadelic/claude-nomad/compare/v0.67.3...v0.68.0) (2026-09-03)


### What's new

**On native Windows (PowerShell or cmd).** Note: WSL2 behaves like Linux and this does not apply to it.

- **A never-sync warning during `nomad pull` now suggests commands you can paste as they are.** Before a pull, nomad warns when a file that should never travel between machines turns up in your sync repo, and the warning names the git commands to deal with it. A filename containing a space split the suggested command in two, so pasting it acted on neither half. The paths are now quoted.

**On every platform.**

- **`nomad doctor` now warns when your sync repo is carrying a file that should never sync**, such as a credential or a per-machine settings file. Until now one of those was only noticed while it was new or changed, so a file that was committed and then left alone went unmentioned, and the check that did look ran only on Windows. Doctor names the file and the command that stops tracking it without deleting your copy. It only warns.
- **`nomad adopt` no longer fails on a deeply nested folder.** Adopting a shared folder scans it first, and a very deep tree could crash that scan. The scan handles any depth now.
- **A backup nomad cannot write is now reported as a plain error.** Nomad copies anything it is about to overwrite into a backup first. When that copy fails, say a full disk or a permissions problem, you get one message naming what it was copying, where it was going, and why it failed, instead of a crash report file. The message also says a partial copy may be left behind.

Everything else in this release is dependency updates.


### Added

* **doctor:** warn when the sync repo tracks a never-synced file ([#562](https://github.com/funkadelic/claude-nomad/issues/562)) ([a1b3f71](https://github.com/funkadelic/claude-nomad/commit/a1b3f71a0a3deecac81e0bcc9e8ee214c1e50a4e))


### Fixed

* **adopt:** handle deep directories and report a failed backup ([#560](https://github.com/funkadelic/claude-nomad/issues/560)) ([2b19ccb](https://github.com/funkadelic/claude-nomad/commit/2b19ccba5959efb7b42d16ee0db862df4d92a0ac))
* **backup:** report a failed backup instead of writing a crash report ([#561](https://github.com/funkadelic/claude-nomad/issues/561)) ([9d8484c](https://github.com/funkadelic/claude-nomad/commit/9d8484cdb59eb5a5905dfb0a3e16ae952acead5f))
* **pull:** quote file paths in the never-sync warning's suggested commands ([#559](https://github.com/funkadelic/claude-nomad/issues/559)) ([070cc17](https://github.com/funkadelic/claude-nomad/commit/070cc1709263d46cc50d01e99c345b3955d729ed))


### Dependencies

* bump fast-uri from 3.1.5 to 3.1.7 ([#563](https://github.com/funkadelic/claude-nomad/issues/563)) ([7bf62e3](https://github.com/funkadelic/claude-nomad/commit/7bf62e3e481246b7c8125e31fb2df6654241dd54))
* bump the codeql-action group across 1 directory with 2 updates ([#556](https://github.com/funkadelic/claude-nomad/issues/556)) ([ad3ae73](https://github.com/funkadelic/claude-nomad/commit/ad3ae739043ae24f560d0ddd56baff79bb6b6ad6))
* bump the dev-dependencies group across 1 directory with 3 updates ([#555](https://github.com/funkadelic/claude-nomad/issues/555)) ([02aebe2](https://github.com/funkadelic/claude-nomad/commit/02aebe2a6407dcd4be67fe9e33723c735a1c44cd))
* bump the prod-dependencies group in /docs-site with 3 updates ([#557](https://github.com/funkadelic/claude-nomad/issues/557)) ([b6b5c8a](https://github.com/funkadelic/claude-nomad/commit/b6b5c8aebebcc8e4c73ac12d511bc972bda553d7))

## [0.67.3](https://github.com/funkadelic/claude-nomad/compare/v0.67.2...v0.67.3) (2026-08-29)

### What's new

**On native Windows (PowerShell or cmd).** Note: WSL2 behaves like Linux and this does not apply to it.

- **`nomad pull` now warns about a file that should never be synced, even when your gitignore hides it.** Before a pull, nomad checks your sync repo for files that have no business travelling between machines, such as credentials or per-host settings, and warns when one turns up under `shared/`. A file covered by a gitignore rule was invisible to that check, so it could sit there unmentioned. Nomad now names the file, along with the `git check-ignore` command that tells you which rule hid it, which is often a rule in your global git config rather than anything you wrote for this repo. It only warns. Nothing is deleted, because nomad cannot publish a file git ignores, so there is nothing to undo.

The rest of this release is internal: a regression test for the Windows `nomad sync` path, a stricter check on the test suite's own mock handling, and test-result reporting in CI. Nothing else changes what nomad does.



### Fixed

* **pull:** report gitignored denylisted paths under shared/ ([#553](https://github.com/funkadelic/claude-nomad/issues/553)) ([b226902](https://github.com/funkadelic/claude-nomad/commit/b226902e4361a3325a2fd0495e5abbd532f7d806))


### Changed

* report test results to Codecov Test Analytics ([#551](https://github.com/funkadelic/claude-nomad/issues/551)) ([a1fb555](https://github.com/funkadelic/claude-nomad/commit/a1fb5558185e6a97a8a026eeb05d3ef6a9834f28))


### Documentation

* clean up the documentation prose ([#549](https://github.com/funkadelic/claude-nomad/issues/549)) ([cd8c40d](https://github.com/funkadelic/claude-nomad/commit/cd8c40d2f2877a868876e9ab338f4884060e90d9))


### Testing

* scope the doMock/doUnmock symmetry guard to every describe ([#552](https://github.com/funkadelic/claude-nomad/issues/552)) ([ebe4af9](https://github.com/funkadelic/claude-nomad/commit/ebe4af988fed37b9ced1a3a42dd736fb1901c888))
* **sync:** add a cross-platform parity journey for nomad sync ([f87464d](https://github.com/funkadelic/claude-nomad/commit/f87464dcf7bf23341f1b8b8d4ae2eaefe0cc4e08))

## [0.67.2](https://github.com/funkadelic/claude-nomad/compare/v0.67.1...v0.67.2) (2026-08-24)

### What's new

**On all supported platforms, i.e. \*nix, Mac, WSL2, and native Windows.**

- **`nomad adopt` no longer calls a broken shortcut adopted.** If a name in `~/.claude/` already points into your sync repo but the repo side is missing, broken, or unreadable, adopt used to report it as already adopted and leave it there. It now says which of those three it found, so you can tell a healthy setup from one that quietly stopped working. It still finishes cleanly, since it only looks and reports.

**On native Windows (PowerShell or cmd).** Note: WSL2 behaves like Linux and none of these apply to it.

- **A push no longer reports success after skipping a broken shared item.** When an item in your sync repo pointed at something that was no longer there, the push dropped it without a word, so the edits you made on that machine never reached the repo and the push still said it worked. It now warns and names the item. Two more cases used to skip every shared item in silence and now report once: a `shared/` folder that cannot be read at all, and a file sitting where that folder should be.
- **`nomad adopt` refuses a broken shared item instead of claiming it worked.** `nomad pull` cannot repair a broken pointer, since it copies from it, so adopt now stops and says so rather than sending you to a command that cannot help.

**On \*nix, Mac, and WSL2.** Note: native Windows keeps a real copy of each shared item, so this state is normal there and never reported.

- **`nomad doctor` stops sending you to a command that would refuse.** When a folder of your own sits where a shared item belongs and your sync repo already holds content under that name, doctor used to tell you to run `nomad adopt <name>`, which turns that exact case away. Doctor now describes the collision and gives you both ways out, and warns that either one throws away a copy.

### Fixed

* stop reporting success when a shared item is broken in the sync repo ([#538](https://github.com/funkadelic/claude-nomad/issues/538)) ([10961b9](https://github.com/funkadelic/claude-nomad/commit/10961b910ff49b4b146436aee860ae2b7b321fb6))
* warn once about a broken shared folder and only suggest adopt when it can help ([#540](https://github.com/funkadelic/claude-nomad/issues/540)) ([8d3033d](https://github.com/funkadelic/claude-nomad/commit/8d3033d6f72ae45b4329fbc6a0e8d66367a63db7))


### Changed

* **tests:** skip the suite for docs-site-only changes ([#548](https://github.com/funkadelic/claude-nomad/issues/548)) ([52cbe18](https://github.com/funkadelic/claude-nomad/commit/52cbe18b9cd67e338f3a269d8ec42610312a4150))


### Dependencies

* bump astro from 7.2.2 to 7.2.4 in /docs-site in the prod-dependencies group across 1 directory ([#545](https://github.com/funkadelic/claude-nomad/issues/545)) ([f888dbd](https://github.com/funkadelic/claude-nomad/commit/f888dbdb2e6caa2e8c6fdc8cf49113c990eea54a))
* bump the codeql-action group across 1 directory with 2 updates ([#544](https://github.com/funkadelic/claude-nomad/issues/544)) ([0754b7b](https://github.com/funkadelic/claude-nomad/commit/0754b7b0d38f6390ef319661219ed17cabfeb6ca))
* bump the dev-dependencies group across 1 directory with 2 updates ([#547](https://github.com/funkadelic/claude-nomad/issues/547)) ([1b0f539](https://github.com/funkadelic/claude-nomad/commit/1b0f5394e929e948082881486358f04347433330))
* bump the dev-dependencies group with 2 updates ([#541](https://github.com/funkadelic/claude-nomad/issues/541)) ([a1fef0c](https://github.com/funkadelic/claude-nomad/commit/a1fef0c37c7bcddf7571e5a40c8c78d620d8cd33))
* bump the stryker group from 9.6.1 to 10.0.0 ([#546](https://github.com/funkadelic/claude-nomad/issues/546)) ([e9980e8](https://github.com/funkadelic/claude-nomad/commit/e9980e8ec7c27307496946e2f45298d9c247e720))

## [0.67.1](https://github.com/funkadelic/claude-nomad/compare/v0.67.0...v0.67.1) (2026-08-20)

### What's new

**On all supported platforms, i.e. \*nix, Mac, WSL2, and native Windows.**

- **A project in a folder named `sessions`, `tasks`, `plans`, or `cache` now syncs its own history.** Those names, along with `debug`, `jobs`, `security`, and a few more, belong to nomad's own working folders, so a project of yours that happened to share one was refused as though it held something private. Nothing in it was, and the name alone decided it. Those projects now sync like any other, and nomad still checks what is actually inside a folder exactly as before.
- **A per-host settings file sitting at the very top of a folder you share now stays out of your sync repo.** Inside a folder you opted into sharing, nomad already blocked `settings.local.json` and anything else shaped like a credential file at every level except the very top, where one could slip past and reach your other machines. The top level is now covered too.

**On native Windows (PowerShell or cmd).** Note: WSL2 behaves like Linux and none of these apply to it.

- **A pull no longer removes that project's transcripts from your sync repo.** The same name check ran during a pull, where it deleted rather than refused, so every pull stripped that project's saved history out of the sync repo. Each one left a backup under `~/.cache/claude-nomad/backup/`, but never put anything back. Pulls now leave those projects alone.
- **When a sync cannot remove or back up a file, it now tells you why.** These warnings sometimes printed the word `undefined` where the reason belongs, so you got a filename and nothing else. They now carry the real reason. A failure arriving in an unexpected form could also stop the cleanup partway through, leaving the files after the first problem unhandled and unmentioned. The pass now runs to the end and reports everything it did.


### Fixed

* **config:** stop a project's own folder name from blocking its history ([#536](https://github.com/funkadelic/claude-nomad/issues/536)) ([1994c55](https://github.com/funkadelic/claude-nomad/commit/1994c55a32c62220e8d7291554f95099b2c12eba))
* **mirror:** name the reason in sync warnings instead of undefined ([#537](https://github.com/funkadelic/claude-nomad/issues/537)) ([e973ff3](https://github.com/funkadelic/claude-nomad/commit/e973ff392e369694e517c5aabfb26c996836378f))


### Changed

* **codeql:** exclude test files from security scanning ([#534](https://github.com/funkadelic/claude-nomad/issues/534)) ([c86a6d3](https://github.com/funkadelic/claude-nomad/commit/c86a6d3c80a640e0a251181c8c0461edef2375da))


### Dependencies

* bump fast-uri from 3.1.4 to 3.1.5 ([#527](https://github.com/funkadelic/claude-nomad/issues/527)) ([6a8f6ba](https://github.com/funkadelic/claude-nomad/commit/6a8f6baa534dae9d9e6786acf96627c85bb8d400))
* bump js-yaml from 4.3.0 to 4.3.1 in /docs-site ([#529](https://github.com/funkadelic/claude-nomad/issues/529)) ([a4e541f](https://github.com/funkadelic/claude-nomad/commit/a4e541fd74100527306ebaa713a2a730ffe98af7))
* bump nanoid from 3.3.15 to 3.3.18 in /docs-site ([#531](https://github.com/funkadelic/claude-nomad/issues/531)) ([0a0f53e](https://github.com/funkadelic/claude-nomad/commit/0a0f53ee46e3b69babd82b84e39c6982791f8896))
* bump postcss from 8.5.15 to 8.5.26 in /docs-site ([#530](https://github.com/funkadelic/claude-nomad/issues/530)) ([413f75d](https://github.com/funkadelic/claude-nomad/commit/413f75db6c292785f6b7d67fbd629680d5b39e04))
* bump postcss from 8.5.16 to 8.5.26 ([#532](https://github.com/funkadelic/claude-nomad/issues/532)) ([b03bd62](https://github.com/funkadelic/claude-nomad/commit/b03bd62ab77249bdcc31c78ac2440da434b2de39))
* bump svgo from 4.0.1 to 4.0.2 in /docs-site ([#528](https://github.com/funkadelic/claude-nomad/issues/528)) ([a424693](https://github.com/funkadelic/claude-nomad/commit/a4246932d01a79082383d6a09e08e7542eb7a873))

## [0.67.0](https://github.com/funkadelic/claude-nomad/compare/v0.66.0...v0.67.0) (2026-08-18)

### What's new

**On all supported platforms, i.e. \*nix, Mac, WSL2, and native Windows.**

- **Your backup cache no longer collects empty folders.** Every sync saves a copy of anything it is about to overwrite into a dated folder under `~/.cache/claude-nomad/backup/`, and it creates that folder before it touches your files so a full disk or a permissions problem stops the sync before it has changed anything. A sync that turns out to have nothing to save now clears its own folder instead of leaving an empty one behind, and so does one that stops early.
- **`nomad clean --backups` removes empty backup folders whatever their age.** They hold nothing to recover, so neither the 14-day default nor `--keep <N>` keeps one alive, and they no longer use up the slots `--keep <N>` reserves: ask for the five newest and you get the five newest that actually hold something. Backups holding anything at all, a file or even a link, are left exactly as before. `nomad clean --backups --dry-run` always prints its preview, since it changes nothing and never waits on another command.
- **`nomad adopt` no longer runs at the same time as a pull, push, or sync.** It waits its turn the way those commands already wait for each other, so a cleanup or a sync running in another terminal cannot remove or overwrite a backup that adopt is still writing. If another one is already running, adopt says so and does nothing rather than starting a move it cannot finish safely. Previewing with `nomad adopt <name> --dry-run` never waits, since it only reads and prints.


### Added

* clean up the empty folders in your backup cache ([#525](https://github.com/funkadelic/claude-nomad/issues/525)) ([3f5ae92](https://github.com/funkadelic/claude-nomad/commit/3f5ae92e46173364f5e9c66e4963bcc716c813e6))


### Fixed

* **ci:** base the drift branch on main on a dispatch run ([#524](https://github.com/funkadelic/claude-nomad/issues/524)) ([3e94c1e](https://github.com/funkadelic/claude-nomad/commit/3e94c1e2df9296a539c71eac873058cb69225d78))

## [0.66.0](https://github.com/funkadelic/claude-nomad/compare/v0.65.0...v0.66.0) (2026-08-17)

### What's new

**On all supported platforms, i.e. \*nix, Mac, WSL2, and native Windows.**

- **A folder you share now carries everything inside it.** If you share a folder through `sharedDirs`, its subfolders travel with it, including ones with everyday names like `sessions`, `plans`, `tasks`, and `cache`. Those names used to be refused wherever they appeared, so a push could fail, or `nomad adopt` could turn you away, over a folder holding nothing sensitive. Your Claude login, your credential files, your per-host settings, and your local history still never leave the machine, in either direction.
- **`nomad adopt` checks the whole folder before it moves anything.** It used to copy everything, so a file that never syncs between machines could land in your repo and fail your next push, on content you never chose to add. Adopt now stops before touching anything and names every path it objected to and why: a name that collides with the never-sync list, which renaming clears, or a name that looks like a credential file, where renaming only helps if the new name looks different too. `--dry-run` gives exactly the same answer as the real run, so you can check a folder before committing to it.
- **An interrupted `nomad adopt` now explains itself instead of writing a crash report.** If another program has the directory open, or its permissions block the move partway through, the command says what happened, where your content ended up, and what to run next. Your content is safe in every one of these cases: either it was never touched on this machine, or it is already in the repo.

**On native Windows (PowerShell or cmd).** Note: WSL2 behaves like Linux and none of these apply to it.

- **A push no longer publishes a folder you never asked to share.** Windows keeps your shared config as real file copies rather than symlinks, and a push used to pick up any folder sitting in your Claude directory and publish it to your other machines. Sharing is now the same deliberate step it has always been on macOS and Linux: run `nomad adopt <name>` once, then push. Your existing shared folders keep syncing exactly as before.
- **`nomad doctor --verbose` names a folder your repo does not carry yet.** It lists the local copies that are still private to this machine, and the command that shares one.
- **One unreadable file no longer ends your pull.** A single config file that another program has open, or that your account cannot read, used to stop the whole pull with a crash report. Nomad now names the file and the reason, then carries on: your settings, your skills, and your session history all still sync, and the command finishes normally. The warning also says whether the file is still there or has been removed, and points at the backup copy when there is one.
- **`nomad adopt` recovers cleanly when it cannot restore your local copy.** Adopt finishes by copying the folder back out of the sync repo so this machine keeps a usable copy. If that copy was blocked, the command used to end in a crash report, with the folder gone from your Claude directory and nothing staged for publishing. It now stops with a plain message naming the folder and the reason, stages the adopted content either way, and tells you to run `nomad pull` before your next push and why that order matters. A half written folder left behind by the interrupted copy is removed, so a later push cannot replace your adopted folder with the partial one.
- **A refused `nomad pull --force-remote` now tells you what actually clears it.** The old advice did not work, and would land you back on the same refusal. The message now gives the steps that finish the job and names the one that clears the check, and it says that the stuck rebase has already been undone by that point, so retrying is now just an ordinary pull. It no longer calls every listed file at risk, since the list can include files where the shared repo is simply ahead of yours. The quickstart says the same thing and links to the matching recovery steps in the FAQ.


### Added

* carry your own subfolders inside a shared directory ([#522](https://github.com/funkadelic/claude-nomad/issues/522)) ([791eef9](https://github.com/funkadelic/claude-nomad/commit/791eef9685672eb16113f79b7160c3988fae8ebc))


### Fixed

* **adopt:** say what happened when a move cannot finish ([#516](https://github.com/funkadelic/claude-nomad/issues/516)) ([d5e8add](https://github.com/funkadelic/claude-nomad/commit/d5e8addac0ba769f340b776ffeb5e96a95877eea))
* **adopt:** stop a native Windows adopt from ending in a crash report ([#514](https://github.com/funkadelic/claude-nomad/issues/514)) ([0e9bee9](https://github.com/funkadelic/claude-nomad/commit/0e9bee9cc6d32ce71db2f290897de9a256b3a10c))
* **adopt:** stop adopt from copying host-only files into your synced config ([#517](https://github.com/funkadelic/claude-nomad/issues/517)) ([9f92706](https://github.com/funkadelic/claude-nomad/commit/9f92706fa6ce06635b8c3fef0e76d34484a40696))
* **ci:** keep the drift PR updatable on a second push ([#523](https://github.com/funkadelic/claude-nomad/issues/523)) ([ff6cdc6](https://github.com/funkadelic/claude-nomad/commit/ff6cdc631002bdbabb5948b7d5c41634adc5a771))
* **pull:** keep a native Windows pull going when one shared file cannot be read ([#512](https://github.com/funkadelic/claude-nomad/issues/512)) ([32ea631](https://github.com/funkadelic/claude-nomad/commit/32ea63195f260556ebd246ca03d63f7ee1758753))
* **pull:** say what actually clears a refused recovery ([#515](https://github.com/funkadelic/claude-nomad/issues/515)) ([a97fed2](https://github.com/funkadelic/claude-nomad/commit/a97fed27a0c0439631594fe6c7213e6e6df45062))


### Dependencies

* bump astro from 7.2.0 to 7.2.2 in /docs-site in the prod-dependencies group across 1 directory ([#521](https://github.com/funkadelic/claude-nomad/issues/521)) ([4e5e4ca](https://github.com/funkadelic/claude-nomad/commit/4e5e4ca0d0a8d551f3fa743818bb3a196325254d))
* bump starlight-links-validator from 0.25.2 to 0.25.3 in /docs-site in the dev-dependencies group across 1 directory ([#520](https://github.com/funkadelic/claude-nomad/issues/520)) ([77d1a24](https://github.com/funkadelic/claude-nomad/commit/77d1a24303a14c8d8556d9d69ece4990572797f4))
* bump the codeql-action group with 2 updates ([#519](https://github.com/funkadelic/claude-nomad/issues/519)) ([9e45462](https://github.com/funkadelic/claude-nomad/commit/9e45462797059f52efbfbaec8d2a65d52455b3a9))
* bump the dev-dependencies group across 1 directory with 5 updates ([#518](https://github.com/funkadelic/claude-nomad/issues/518)) ([2feb689](https://github.com/funkadelic/claude-nomad/commit/2feb6893c61e815940fd182995b01c3be93be728))

## [0.65.0](https://github.com/funkadelic/claude-nomad/compare/v0.64.1...v0.65.0) (2026-08-13)

### What's new

**On native Windows (PowerShell or cmd).** Note: WSL2 behaves like Linux and none of these apply to it.

- **`nomad pull --force-remote` no longer discards edits you have not published.** The flag exists to rescue a sync repo that got stuck part-way through an update. On native Windows it also skipped the step that saves your local shared-config edits into the repo, every time it ran, even on a healthy machine with nothing to rescue. That was the flag's only visible effect on a healthy repo, and nothing told you it had happened. It now rescues a stuck repo and nothing else, and when a rescue genuinely does replace your copies, the pull says how many and where your previous ones were saved.
- **A pull now says what it did to your shared config.** On Windows your shared config is kept as real file copies rather than symlinks, so every pull starts by copying your local edits into the sync repo. That step used to be silent. It now prints a `Symlinks` section naming each file it picked up, and each file it removed from the repo because you deleted it here. If a file cannot be read at all, because another program is holding it open or its permissions changed, the pull names it and says why rather than leaving a silent gap. `nomad diff` and `nomad pull --dry-run` read from the same place, so a preview now matches what a real pull does.
- **Windows keeps the same things out of your sync repo that your other machines do.** The Windows copy step used to hold back only files whose names looked like passwords or keys. It now skips everything on the never-sync list, so the folders Claude Code uses for its own state, named things like `sessions`, `tasks`, `plans`, and `cache`, stay on the machine even when they sit inside a folder you share. If one of them is already sitting in your sync repo, the pull tells you, and takes a backup copy before removing it.

**On all supported platforms, i.e. \*nix, Mac, WSL2, and native Windows.**

- **`nomad doctor` names the files that have drifted.** When it reports that your skills or your shared config no longer match the repo, it lists them. Before, you got a count and had to run it again with `--verbose` to find out which files it meant.
- **`nomad pull --force-remote` tells you when there was nothing to rescue.** On a repo that is not stuck it now says so and pulls normally, instead of appearing to do nothing. If it cannot tell whether the repo is stuck, it says that too rather than reporting a clean repo. The help text, README, and docs site now agree on what the flag does.


### Added

* **doctor:** open with the nomad wordmark and name the diverging files ([#508](https://github.com/funkadelic/claude-nomad/issues/508)) ([1fea0c7](https://github.com/funkadelic/claude-nomad/commit/1fea0c7913b38f934d529d888a0aef96dc1dfc08))
* make the win32 pre-pull mirror visible and gate what it writes ([#503](https://github.com/funkadelic/claude-nomad/issues/503)) ([8d3a76d](https://github.com/funkadelic/claude-nomad/commit/8d3a76dd42c89efd38b2a76b2684b8b4014878ac))
* **pull:** report the shared files a pull removes, not just the ones it captures ([#510](https://github.com/funkadelic/claude-nomad/issues/510)) ([9ab6ef5](https://github.com/funkadelic/claude-nomad/commit/9ab6ef5b9961a8542eb25a650ada27bd3bdf9de6))


### Fixed

* **mirror:** report what the never-sync cleanup actually removed ([#509](https://github.com/funkadelic/claude-nomad/issues/509)) ([6596ed3](https://github.com/funkadelic/claude-nomad/commit/6596ed341d4e764b29a56bb73f900aa6dd48fcc9))
* **mirror:** warn when the win32 mirror skips a name it cannot stat ([#505](https://github.com/funkadelic/claude-nomad/issues/505)) ([5806db6](https://github.com/funkadelic/claude-nomad/commit/5806db6e2d2861747738d498d0255fe0483a6650))
* **pull:** make --force-remote mean wedge recovery again ([#506](https://github.com/funkadelic/claude-nomad/issues/506)) ([2bf8d5d](https://github.com/funkadelic/claude-nomad/commit/2bf8d5d3b19e8c022ff1137be96b0f009e5503df))


### Changed

* fail the gitleaks install on a download error, not a checksum mismatch ([#504](https://github.com/funkadelic/claude-nomad/issues/504)) ([724dd3c](https://github.com/funkadelic/claude-nomad/commit/724dd3c276bdea113f9719e5b62ee0741a3c3885))


### Documentation

* describe what the force-remote recovery warning actually counts ([#507](https://github.com/funkadelic/claude-nomad/issues/507)) ([6235858](https://github.com/funkadelic/claude-nomad/commit/6235858e40459e136deff4b081187c89b9e7b670))
* keep the Windows explainer in one place ([#511](https://github.com/funkadelic/claude-nomad/issues/511)) ([9a9287f](https://github.com/funkadelic/claude-nomad/commit/9a9287f87d86e2353ca4a0d936346482e37a1041))


### Dependencies

* bump @astrojs/starlight from 0.41.6 to 0.41.7 in /docs-site in the prod-dependencies group ([#499](https://github.com/funkadelic/claude-nomad/issues/499)) ([61ecb3f](https://github.com/funkadelic/claude-nomad/commit/61ecb3fef0213c6bc0f2a36713da0e166e356238))
* bump astro from 7.1.6 to 7.2.0 in /docs-site ([#500](https://github.com/funkadelic/claude-nomad/issues/500)) ([4909e02](https://github.com/funkadelic/claude-nomad/commit/4909e02e5754081432e567cae2344989ab8b1309))
* bump the codeql-action group across 1 directory with 2 updates ([#498](https://github.com/funkadelic/claude-nomad/issues/498)) ([ad3310d](https://github.com/funkadelic/claude-nomad/commit/ad3310d33e9662ae407d304ef949efd1bebf9c3e))
* bump the dev-dependencies group across 1 directory with 4 updates ([#501](https://github.com/funkadelic/claude-nomad/issues/501)) ([446c6da](https://github.com/funkadelic/claude-nomad/commit/446c6dae3905609bef1d3ec4366d58e50651c44a))

## [0.64.1](https://github.com/funkadelic/claude-nomad/compare/v0.64.0...v0.64.1) (2026-08-07)

### What's new

- **A stray dot or space at the end of a file name no longer hides a secret.** nomad never copies password and key files (things like `.env`, `id_rsa`, or `server.pem`) out of the project folders you sync. It spots them by name, and a name with an extra dot or space on the end, such as `.env.`, did not match, so a file like that could end up in your sync repo. It matches now, and so do the other files nomad always keeps out, such as `settings.local.json`. Nothing changes in how you use nomad. It simply catches more ways of writing the same names it already blocked.
- **A `.claude` folder is recognized however it is capitalized.** If a project had a folder named `.Claude` instead of `.claude`, nomad checked what was inside it less carefully than it should have. Both are treated the same now.
- **A folder name nomad will never sync is turned down as soon as you add it.** You can ask nomad to sync extra folders by listing their names in `path-map.json`. If a name you list is one nomad refuses to sync, because it looks like a password file, or because it is a name that causes trouble on one of the machines you sync to, you are told straight away and told why. Before, nothing was said until a later `nomad push` stopped without explaining itself. `nomad doctor` also lists any names in this situation and what to do about them.

All of this applies on macOS, Linux, WSL2, and native Windows.


### Fixed

* **config:** close the trailing-dot bypass in the secret-name guard ([#495](https://github.com/funkadelic/claude-nomad/issues/495)) ([9aaf5d9](https://github.com/funkadelic/claude-nomad/commit/9aaf5d958027a3557974c1ab32254c6171aea631))
* reject a secret-shaped name as a shared dir ([#493](https://github.com/funkadelic/claude-nomad/issues/493)) ([3054464](https://github.com/funkadelic/claude-nomad/commit/3054464c91c974a7abdad24b2067bab8386e1dfd))


### Changed

* **release:** publish the release body from CHANGELOG.md ([#496](https://github.com/funkadelic/claude-nomad/issues/496)) ([e7bff07](https://github.com/funkadelic/claude-nomad/commit/e7bff07504935e563936733eae1146dc6eeaca83))

## [0.64.0](https://github.com/funkadelic/claude-nomad/compare/v0.63.2...v0.64.0) (2026-08-05)

### What's new

- **Native Windows: deleting a shared config file now sticks.** On native Windows (PowerShell or cmd), deleting a file inside a synced folder, say `~/.claude/commands/old.md`, used to leave it sitting in the sync repo, and the next `nomad pull` put it straight back. The deletion is now carried into the sync repo instead, so it survives the pull and reaches your other machines. Nothing is removed unless this machine's own record shows it had the file, and every removed file is copied to the backup directory first. The first pull after upgrading has no record yet, so deletions start propagating from the pull after that. macOS, Linux, and WSL2 were never affected: they symlink shared config, so deleting the file was always a deletion in the repo.
- **Native Windows: a name clash during a pull now explains itself.** If a file you created inside a synced folder has the same name as one an incoming update adds, the pull stops before changing anything. You used to be left with git's own error, which pointed at a copy inside the sync repo and told you to move it, and following that advice looped, because the next pull copied your file back over it. You now get the file under `~/.claude/` to act on and the two ways to finish, keep the incoming version or keep both and merge them, and nomad clears its own copy out of the way for you. Your file is untouched either way.
- **Native Windows shared-config changes show up in a preview first.** `nomad pull --dry-run` and `nomad diff` now list both the edits being carried into the repo and the files being removed from it, worked out before the pull so the preview and the real run agree.
- **`nomad doctor` notices a native Windows shared file that has drifted.** When a synced copy under `~/.claude/` no longer matches the one in the repo, doctor warns about it instead of reporting the machine as healthy. On the symlink platforms there is only ever one file, so there is nothing to drift.
- **`nomad doctor` no longer recognizes `leftArrowOpensAgents`.** Claude Code dropped it from its settings schema, so doctor will flag it as an unknown key if you still have it set. This one applies everywhere, not just on Windows.


### Added

* **pull:** propagate Windows shared-config deletions into the sync repo ([#489](https://github.com/funkadelic/claude-nomad/issues/489)) ([3255fb7](https://github.com/funkadelic/claude-nomad/commit/3255fb7fc54e3c490627e0701d96226403020f7e))


### Fixed

* **pull:** explain a Windows mirror collision instead of forwarding git advice ([#491](https://github.com/funkadelic/claude-nomad/issues/491)) ([2f13a61](https://github.com/funkadelic/claude-nomad/commit/2f13a619ca066ea707cc7b7e7e0e738a136ebf9f))


### Changed

* **doctor:** sync settings schema keys ([#488](https://github.com/funkadelic/claude-nomad/issues/488)) ([78bcf7c](https://github.com/funkadelic/claude-nomad/commit/78bcf7c17b8557f6f26e33bd74405fb8cd7228a8))


### Documentation

* distinguish native Windows from WSL2 in the user docs ([#492](https://github.com/funkadelic/claude-nomad/issues/492)) ([f6b1e9e](https://github.com/funkadelic/claude-nomad/commit/f6b1e9ee1feba24150b03741a255793b4238f253))

## [0.63.2](https://github.com/funkadelic/claude-nomad/compare/v0.63.1...v0.63.2) (2026-08-04)

### What's new

- **`nomad doctor` stops warning about settings you legitimately set.** The list of settings it recognizes has been updated and synced with the current Claude Code settings schema, so settings the app actually writes (quiet hours, the break reminder, the token-usage reminder, and others) are no longer reported as unknown keys on an otherwise healthy machine. Entries that were never settings at all have been dropped at the same time.
- **A new Claude Code setting is recognized within a day.** The job that tracks the official settings list ran once a week, so a setting added on a Tuesday could be reported as unknown until the following Monday. It now runs daily.
- **The list keeps its own bookkeeping straight from here.** When a setting Claude Code writes ahead of its published documentation is later documented, it now moves across on its own instead of being recorded in two places at once.


### Fixed

* **doctor:** refresh APP_ONLY_KEYS against the current settings schema ([#487](https://github.com/funkadelic/claude-nomad/issues/487)) ([1102b41](https://github.com/funkadelic/claude-nomad/commit/1102b4180fd53b90e869dc00736b3e62c9a997cc))


### Changed

* **doctor:** sync settings schema keys ([#483](https://github.com/funkadelic/claude-nomad/issues/483)) ([c406281](https://github.com/funkadelic/claude-nomad/commit/c4062811e6568f4e3d1c1be44a090de8df810385))
* run the settings schema drift check daily ([#486](https://github.com/funkadelic/claude-nomad/issues/486)) ([090f247](https://github.com/funkadelic/claude-nomad/commit/090f247d5e941d08300138967560e09487f6c387))


### Dependencies

* bump npm-run-all2 from 9.0.2 to 9.0.3 in the dev-dependencies group ([#480](https://github.com/funkadelic/claude-nomad/issues/480)) ([9e9e7ef](https://github.com/funkadelic/claude-nomad/commit/9e9e7efcc586deafd1ce03224b88ffe8e7a0d023))
* bump the codeql-action group across 1 directory with 2 updates ([#481](https://github.com/funkadelic/claude-nomad/issues/481)) ([0905267](https://github.com/funkadelic/claude-nomad/commit/0905267f2a74c23a41bde5947edaa9b823d59940))
* bump the prod-dependencies group across 1 directory with 2 updates ([#485](https://github.com/funkadelic/claude-nomad/issues/485)) ([d77491d](https://github.com/funkadelic/claude-nomad/commit/d77491d241b9faf2cacb87b54d58591ca1dd3bef))

## [0.63.1](https://github.com/funkadelic/claude-nomad/compare/v0.63.0...v0.63.1) (2026-07-31)


### Fixed

* **push:** correct gitleaks column offsets in recovery prompts ([#478](https://github.com/funkadelic/claude-nomad/issues/478)) ([e230993](https://github.com/funkadelic/claude-nomad/commit/e2309932456f5646694685dd0c3b6b6e1007059f))

## [0.63.0](https://github.com/funkadelic/claude-nomad/compare/v0.62.6...v0.63.0) (2026-07-31)

### What's new

- **Windows: your own edits to shared config are no longer reverted.** On Windows, editing a synced file like `~/.claude/CLAUDE.md` and then running `nomad pull` overwrote it from the repo, and `nomad sync` went on to publish the reverted version, silently undoing the change you ran sync to publish. Your edit is now carried into the sync repo first, so it survives the pull and gets published instead.
- **The secret prompt on push is readable and asks once per secret.** When a push finds a possible secret it used to ask the same question several times over for one secret, and the snippet it showed was mostly noise. It now asks once per secret and describes what was actually found, so you can tell a real credential from a false positive at a glance.
- **Three ways that prompt could show you a secret it meant to hide are closed**, along with a case where allowing one false positive could quietly let a real secret through beside it on the same line.


### Added

* **pull:** stop Windows pulls reverting unpublished shared-config edits ([#476](https://github.com/funkadelic/claude-nomad/issues/476)) ([16fa692](https://github.com/funkadelic/claude-nomad/commit/16fa6925477fb56dd0104c8106cbdaf2ff27539d))


### Fixed

* **push:** rework the leak recovery prompt and close disclosure paths ([#477](https://github.com/funkadelic/claude-nomad/issues/477)) ([a1ccb9a](https://github.com/funkadelic/claude-nomad/commit/a1ccb9af7ac718ee43a5629f9d5ee6ca89c84114))


### Testing

* **push:** close doMock/doUnmock asymmetry in the push cluster ([#475](https://github.com/funkadelic/claude-nomad/issues/475)) ([9c0d5ab](https://github.com/funkadelic/claude-nomad/commit/9c0d5abf32e3478b85550ee18365bffab425f193))


### Dependencies

* bump actions/checkout from 7.0.0 to 7.0.1 ([#470](https://github.com/funkadelic/claude-nomad/issues/470)) ([4b74689](https://github.com/funkadelic/claude-nomad/commit/4b74689b6b857aeddeb040113e50488fdc0ab2fa))
* bump actions/labeler from 6.2.0 to 7.0.0 ([#469](https://github.com/funkadelic/claude-nomad/issues/469)) ([8a6d413](https://github.com/funkadelic/claude-nomad/commit/8a6d413aa815fa7c2070c29c76d5d5688146ffbd))
* bump the codeql-action group with 2 updates ([#468](https://github.com/funkadelic/claude-nomad/issues/468)) ([d19e7fd](https://github.com/funkadelic/claude-nomad/commit/d19e7fdad1d24f8917c10c9e398cc8c89db9c289))
* bump the dev-dependencies group across 1 directory with 6 updates ([#471](https://github.com/funkadelic/claude-nomad/issues/471)) ([971a82f](https://github.com/funkadelic/claude-nomad/commit/971a82f6dac29dacfa0681b15b33e616dbbdef99))
* bump the prod-dependencies group across 1 directory with 2 updates ([#474](https://github.com/funkadelic/claude-nomad/issues/474)) ([ea259dd](https://github.com/funkadelic/claude-nomad/commit/ea259dd169ce2d7beba9bef83581199ebea5a167))

## [0.62.6](https://github.com/funkadelic/claude-nomad/compare/v0.62.5...v0.62.6) (2026-07-25)


### Fixed

* **nomad:** treat a Ctrl+C prompt abort as a user cancel ([#466](https://github.com/funkadelic/claude-nomad/issues/466)) ([6250627](https://github.com/funkadelic/claude-nomad/commit/62506279155fe02c067675271fa9bc02f341a14b))

## [0.62.5](https://github.com/funkadelic/claude-nomad/compare/v0.62.4...v0.62.5) (2026-07-24)


### Fixed

* close secret-scan parity and safety gaps ([#460](https://github.com/funkadelic/claude-nomad/issues/460)) ([02b8b3b](https://github.com/funkadelic/claude-nomad/commit/02b8b3bc91a4bf2a3cbbd483836ddede7c8bcc7e))
* close skill/memory redaction and dry-run scan parity gaps ([#462](https://github.com/funkadelic/claude-nomad/issues/462)) ([ae281de](https://github.com/funkadelic/claude-nomad/commit/ae281def35618bde81adecd9ab39f2ed16f19b42))
* harden crash-report redactor against best-effort-scan gaps ([#463](https://github.com/funkadelic/claude-nomad/issues/463)) ([703c538](https://github.com/funkadelic/claude-nomad/commit/703c538a6b9c64e941ec70f4281d83c3f5d65ab2))
* **pull:** fail closed when the autostash guard cannot probe the index ([#461](https://github.com/funkadelic/claude-nomad/issues/461)) ([224e10d](https://github.com/funkadelic/claude-nomad/commit/224e10d1e688d47f6ae105fc3ceeb83782445b40))
* **push:** reconcile dry-run leak exit code and recovery-menu UX ([#464](https://github.com/funkadelic/claude-nomad/issues/464)) ([a9fcf8b](https://github.com/funkadelic/claude-nomad/commit/a9fcf8badbcf7358a9fe2a3be32449243ad048f3))
* **update:** report a no-op when already on the latest version ([#465](https://github.com/funkadelic/claude-nomad/issues/465)) ([6066124](https://github.com/funkadelic/claude-nomad/commit/60661244f875699dc75a5bb5357979336032b1b0))


### Changed

* add staged gate runner and local dev-loop caches ([#458](https://github.com/funkadelic/claude-nomad/issues/458)) ([81da5e7](https://github.com/funkadelic/claude-nomad/commit/81da5e7db0db90e7b66d053383daf8d033a5869d))

## [0.62.4](https://github.com/funkadelic/claude-nomad/compare/v0.62.3...v0.62.4) (2026-07-21)


### Fixed

* **sync:** compute the dry-run pull preview after the fetch ([#451](https://github.com/funkadelic/claude-nomad/issues/451)) ([8118625](https://github.com/funkadelic/claude-nomad/commit/81186258896081a7b2a2585f40eed67bd3e5c6b6))


### Changed

* **pull:** split commands.pull.recovery.ts on the force-remote seam ([#456](https://github.com/funkadelic/claude-nomad/issues/456)) ([1c1875b](https://github.com/funkadelic/claude-nomad/commit/1c1875b40e67512329e9a2d1215afa7667c29d1c))
* **push:** split redact-all batch from recovery actions ([#457](https://github.com/funkadelic/claude-nomad/issues/457)) ([b104472](https://github.com/funkadelic/claude-nomad/commit/b104472b87d3f847546ee938900bcaa4ea1abdd8))


### Testing

* precompile the CLI once per vitest run ([#453](https://github.com/funkadelic/claude-nomad/issues/453)) ([e0b043b](https://github.com/funkadelic/claude-nomad/commit/e0b043b851ae9bd89da026199f70d723e213aed9))
* **pull:** reset process.exitCode in beforeEach as well as afterEach ([#450](https://github.com/funkadelic/claude-nomad/issues/450)) ([78943e7](https://github.com/funkadelic/claude-nomad/commit/78943e72a41d4a542a4d6528d995ae9f8a8452cc))

## [0.62.3](https://github.com/funkadelic/claude-nomad/compare/v0.62.2...v0.62.3) (2026-07-21)


### Fixed

* abort when an autostash pop conflicts during rebase ([#448](https://github.com/funkadelic/claude-nomad/issues/448)) ([a22b3df](https://github.com/funkadelic/claude-nomad/commit/a22b3dfdc95478ba09a6cf6bf9994c9d8d9ac416))
* **pull:** stop --force-remote applying conflict-markered config ([#452](https://github.com/funkadelic/claude-nomad/issues/452)) ([5612ac9](https://github.com/funkadelic/claude-nomad/commit/5612ac9c25e25118a73aaa465d2ccd9b16604e8a))
* retain never-pushed local skills on pull ([#449](https://github.com/funkadelic/claude-nomad/issues/449)) ([0faf4f7](https://github.com/funkadelic/claude-nomad/commit/0faf4f726d2982ba9e4b6da9be58b17b838bcd37))

## [0.62.2](https://github.com/funkadelic/claude-nomad/compare/v0.62.1...v0.62.2) (2026-07-21)


### Fixed

* **push:** close the interactive-push secret-gate fail-open ([#446](https://github.com/funkadelic/claude-nomad/issues/446)) ([5de8975](https://github.com/funkadelic/claude-nomad/commit/5de8975f83f5e99711041ef6025fe69933b1ab15))

## [0.62.1](https://github.com/funkadelic/claude-nomad/compare/v0.62.0...v0.62.1) (2026-07-20)


### Changed

* **coderabbit:** skip Snyk security-bump PRs ([#436](https://github.com/funkadelic/claude-nomad/issues/436)) ([10ded7c](https://github.com/funkadelic/claude-nomad/commit/10ded7cb5657b1180f8d33b1fbf73c3000fea6c3))
* **deps:** refresh lockfile for brace-expansion and fast-uri patches ([#445](https://github.com/funkadelic/claude-nomad/issues/445)) ([d4ea973](https://github.com/funkadelic/claude-nomad/commit/d4ea9739a450c71763a98769f48a7deefb38eca5))
* drop 3 dead exports flagged by knip ([#437](https://github.com/funkadelic/claude-nomad/issues/437)) ([51750d8](https://github.com/funkadelic/claude-nomad/commit/51750d8801f96b4bca8137ac863c851d63f7c074))
* **redact:** extract shared live-session guard ([#438](https://github.com/funkadelic/claude-nomad/issues/438)) ([59d8208](https://github.com/funkadelic/claude-nomad/commit/59d82085aaf59a53d8341de6850240fdce4aa7ea))


### Dependencies

* bump actions/setup-node from 6.4.0 to 7.0.0 ([#441](https://github.com/funkadelic/claude-nomad/issues/441)) ([f24a847](https://github.com/funkadelic/claude-nomad/commit/f24a847476e6ec63c4e85715c2ebfc42cce138c3))
* bump astro from 7.0.7 to 7.1.3 in /docs-site ([#444](https://github.com/funkadelic/claude-nomad/issues/444)) ([01d56b7](https://github.com/funkadelic/claude-nomad/commit/01d56b7f20e1ea71f1dd64b7076411abc4fe9c02))
* bump SonarSource/sonarqube-scan-action from 8.2.0 to 8.2.1 ([#443](https://github.com/funkadelic/claude-nomad/issues/443)) ([2928f0f](https://github.com/funkadelic/claude-nomad/commit/2928f0f87e40147a17b068b0053486fee6cbd6e6))
* bump the codeql-action group with 2 updates ([#440](https://github.com/funkadelic/claude-nomad/issues/440)) ([8d30319](https://github.com/funkadelic/claude-nomad/commit/8d303191e692128c5fdc9dfaab7ff1f16eb0780d))
* bump the dev-dependencies group with 2 updates ([#442](https://github.com/funkadelic/claude-nomad/issues/442)) ([22427db](https://github.com/funkadelic/claude-nomad/commit/22427dbbe4fb3f455a6ec24f0d4105dee904ee17))

## [0.62.0](https://github.com/funkadelic/claude-nomad/compare/v0.61.0...v0.62.0) (2026-07-18)


### Added

* **crash-handler:** redacted crash reports for unexpected errors ([#433](https://github.com/funkadelic/claude-nomad/issues/433)) ([cb2d23c](https://github.com/funkadelic/claude-nomad/commit/cb2d23c16165b0004a8769a8ab5c60af026c9577))
* **exit-codes:** documented exit-code contract for scripted callers ([#432](https://github.com/funkadelic/claude-nomad/issues/432)) ([890e6a2](https://github.com/funkadelic/claude-nomad/commit/890e6a2a28d37e6559f7167ae57c695b4d1337f5))
* **push:** handle shared/skills secrets at parity with sessions and memory ([#431](https://github.com/funkadelic/claude-nomad/issues/431)) ([759262c](https://github.com/funkadelic/claude-nomad/commit/759262c52aeaf4e2913fc1421ccd90260327c882))


### Dependencies

* bump markdownlint-cli2 from 0.23.0 to 0.23.1 ([#434](https://github.com/funkadelic/claude-nomad/issues/434)) ([68c6402](https://github.com/funkadelic/claude-nomad/commit/68c6402cea2dbc3a8f9c1eb8fd8db0a416005a53))

## [0.61.0](https://github.com/funkadelic/claude-nomad/compare/v0.60.0...v0.61.0) (2026-07-17)


### Added

* **push:** handle memory/*.md secrets at parity with session transcripts ([#427](https://github.com/funkadelic/claude-nomad/issues/427)) ([d1e544c](https://github.com/funkadelic/claude-nomad/commit/d1e544c4f402dae80e319c62ed1fae903fef6e4b))


### Changed

* **publish:** checkout in smoke-test so setup-node can read .nvmrc ([#424](https://github.com/funkadelic/claude-nomad/issues/424)) ([3d8fd2c](https://github.com/funkadelic/claude-nomad/commit/3d8fd2c66ba7947a9326c46f997c336793786efc))


### Documentation

* correct release-bump, Stryker HOME, and offboarding details ([#429](https://github.com/funkadelic/claude-nomad/issues/429)) ([bb5f0fe](https://github.com/funkadelic/claude-nomad/commit/bb5f0fede4cafb848609134bbd1581ac62d42f2c))
* drop redundant overview file tree in how-it-works ([#428](https://github.com/funkadelic/claude-nomad/issues/428)) ([dd795c8](https://github.com/funkadelic/claude-nomad/commit/dd795c831b876be3ed6bfe1b1313c8ce8f108715))
* **site:** show claude-nomad version badge in the header ([#430](https://github.com/funkadelic/claude-nomad/issues/430)) ([18d5e86](https://github.com/funkadelic/claude-nomad/commit/18d5e864cd5579d79a79fdd8060352afedcc32fe))


### Testing

* **integration:** cover recovery, sync, dry-run, manifest, and eject flows ([#426](https://github.com/funkadelic/claude-nomad/issues/426)) ([c9c5223](https://github.com/funkadelic/claude-nomad/commit/c9c5223117426439ad57e2442137891c379af1f7))

## [0.60.0](https://github.com/funkadelic/claude-nomad/compare/v0.59.0...v0.60.0) (2026-07-15)


### Added

* **links:** preserve live gsd hook entries across regenerateSettings ([#421](https://github.com/funkadelic/claude-nomad/issues/421)) ([10a18ca](https://github.com/funkadelic/claude-nomad/commit/10a18ca7ed6c1851cdc43e46ad616527d41a1f92))
* **sync:** compact output with merged tree and no-op collapse ([#415](https://github.com/funkadelic/claude-nomad/issues/415)) ([9bb9cdd](https://github.com/funkadelic/claude-nomad/commit/9bb9cdd7e901ea463d5c1fb5b66ffc39b2864f8a))
* **sync:** compact summary-only output by default, add --verbose ([#420](https://github.com/funkadelic/claude-nomad/issues/420)) ([b5b95b3](https://github.com/funkadelic/claude-nomad/commit/b5b95b372634a0b372023b399e7f16bb0063ff74))


### Changed

* **lint:** enable sonarjs recommended ruleset with triaged exclusions ([#422](https://github.com/funkadelic/claude-nomad/issues/422)) ([f92fce8](https://github.com/funkadelic/claude-nomad/commit/f92fce8533e06814d5e3f58c1f120adf3e00ded7))
* **tests:** make Defender exclusion step non-fatal ([#419](https://github.com/funkadelic/claude-nomad/issues/419)) ([413a906](https://github.com/funkadelic/claude-nomad/commit/413a9065ef152dfaedd76b325de749070e2165ab))


### Testing

* **integration:** cover extras deny-set, host overrides, and skills sync in round-trip ([#418](https://github.com/funkadelic/claude-nomad/issues/418)) ([70074b5](https://github.com/funkadelic/claude-nomad/commit/70074b5c5a8831a93726576e346e7e89ac511ffa))
* **pull:** fix flaky incomingChanges tests via shared mock instance ([#417](https://github.com/funkadelic/claude-nomad/issues/417)) ([6589887](https://github.com/funkadelic/claude-nomad/commit/6589887d0ac1c77f7696b89a1a518e469e913dae))
* **vitest:** raise subprocess project maxWorkers to 2 ([#423](https://github.com/funkadelic/claude-nomad/issues/423)) ([8fa28b5](https://github.com/funkadelic/claude-nomad/commit/8fa28b5a2ef4cae4816f5b6ad23bf90189a611d1))

## [0.59.0](https://github.com/funkadelic/claude-nomad/compare/v0.58.1...v0.59.0) (2026-07-14)


### Added

* native Windows support via win32 copy-sync modality ([#399](https://github.com/funkadelic/claude-nomad/issues/399)) ([524bce8](https://github.com/funkadelic/claude-nomad/commit/524bce8a3a4a1d900fb28778ed25ba7dd28ffb5d))


### Changed

* add pinned actionlint job and single-source node version via .nvmrc ([#413](https://github.com/funkadelic/claude-nomad/issues/413)) ([e9fde67](https://github.com/funkadelic/claude-nomad/commit/e9fde67b50cbe0f0244a242a8dc9b9a8c7079079))
* drop the windows node 22 test leg ([#402](https://github.com/funkadelic/claude-nomad/issues/402)) ([1973b89](https://github.com/funkadelic/claude-nomad/commit/1973b89439b0d32db72c3046aca6d96b43d2a86c))
* **pages:** deploy docs on release publish instead of every main push ([#411](https://github.com/funkadelic/claude-nomad/issues/411)) ([c0f2658](https://github.com/funkadelic/claude-nomad/commit/c0f2658a8ed0369ef7216d08c7df07bb0635b9d1))
* platform stub helper and extras-sync collision-guard split ([#401](https://github.com/funkadelic/claude-nomad/issues/401)) ([5b3f906](https://github.com/funkadelic/claude-nomad/commit/5b3f906943004be5f3cf3411b6d0a250ce61ff04))
* **sonar:** fix doctor check smells and suppress S5976 for tests ([#409](https://github.com/funkadelic/claude-nomad/issues/409)) ([52e506e](https://github.com/funkadelic/claude-nomad/commit/52e506ebaa9a55b29d7946b408fd2db4b623cdc4))
* **tests:** declare shell pwsh on windows gitleaks step, drop lint ignore ([#414](https://github.com/funkadelic/claude-nomad/issues/414)) ([21a620f](https://github.com/funkadelic/claude-nomad/commit/21a620fb841fe7eb2432044f5ee69f8c0d11736b))
* **tests:** speed up windows leg via Defender scanning exclusion ([#412](https://github.com/funkadelic/claude-nomad/issues/412)) ([a7409bc](https://github.com/funkadelic/claude-nomad/commit/a7409bcf6e5ee4372a0e86c01ddde6653d531e40))


### Testing

* isolate subprocess-heavy tests into a bounded vitest project ([#403](https://github.com/funkadelic/claude-nomad/issues/403)) ([579de5b](https://github.com/funkadelic/claude-nomad/commit/579de5b3583a4968e109fd8987ac25f8b7a9cc54))


### Dependencies

* bump actions/labeler from 6.1.0 to 6.2.0 ([#405](https://github.com/funkadelic/claude-nomad/issues/405)) ([e582f9d](https://github.com/funkadelic/claude-nomad/commit/e582f9df0897614472a10b6ebbe30e2d94f3c9e9))
* bump astro in /docs-site in the prod-dependencies group ([#408](https://github.com/funkadelic/claude-nomad/issues/408)) ([7726450](https://github.com/funkadelic/claude-nomad/commit/7726450933cb54e320e60aa2903ca091c8e6206c))
* bump the codeql-action group across 1 directory with 2 updates ([#404](https://github.com/funkadelic/claude-nomad/issues/404)) ([ddd61c3](https://github.com/funkadelic/claude-nomad/commit/ddd61c34185d2702681d3a8af63ece19dbcfb4c1))
* bump the dev-dependencies group across 1 directory with 5 updates ([#410](https://github.com/funkadelic/claude-nomad/issues/410)) ([e9e98f8](https://github.com/funkadelic/claude-nomad/commit/e9e98f819cf80feeff59627678369cd63dd4b9df))

## [0.58.1](https://github.com/funkadelic/claude-nomad/compare/v0.58.0...v0.58.1) (2026-07-11)


### Fixed

* **sync:** distinguish push/pull/sync summary headers ([#396](https://github.com/funkadelic/claude-nomad/issues/396)) ([e88a3d6](https://github.com/funkadelic/claude-nomad/commit/e88a3d61eaeedd5c6ab7c8d85c3c3e201226e430))

## [0.58.0](https://github.com/funkadelic/claude-nomad/compare/v0.57.1...v0.58.0) (2026-07-11)


### Added

* **preview:** render an Extras section in pull/diff dry-run previews ([#394](https://github.com/funkadelic/claude-nomad/issues/394)) ([6b929dc](https://github.com/funkadelic/claude-nomad/commit/6b929dc7c63aad905ba267f793b31308fa7cb76e))

## [0.57.1](https://github.com/funkadelic/claude-nomad/compare/v0.57.0...v0.57.1) (2026-07-08)


### Fixed

* catch EPERM on directory fsync for Windows compatibility ([#359](https://github.com/funkadelic/claude-nomad/issues/359)) ([d4266b2](https://github.com/funkadelic/claude-nomad/commit/d4266b2ca60a2fc2747628340726d40c774b5bfe))


### Changed

* accept hyphenated commit types in PR title gate ([#393](https://github.com/funkadelic/claude-nomad/issues/393)) ([3be650c](https://github.com/funkadelic/claude-nomad/commit/3be650cb5fffb2b70d058e78672a5e9d9568f310))
* **doctor:** sync settings schema keys ([#389](https://github.com/funkadelic/claude-nomad/issues/389)) ([c0b91c0](https://github.com/funkadelic/claude-nomad/commit/c0b91c0d3e958c79dc0f445bd0c48e43c6c38d5f))
* group codeql-action bumps into a single dependabot PR ([#391](https://github.com/funkadelic/claude-nomad/issues/391)) ([520e8be](https://github.com/funkadelic/claude-nomad/commit/520e8beec96a6e38b1d3bf887f430d7bb5a294e5))


### Dependencies

* bump github/codeql-action from 4.36.2 to 4.36.3 ([#384](https://github.com/funkadelic/claude-nomad/issues/384)) ([f3e630c](https://github.com/funkadelic/claude-nomad/commit/f3e630c11cd6fca5bac5d17f7bc96fa4c56b7dac))
* bump starlight-links-validator ([#387](https://github.com/funkadelic/claude-nomad/issues/387)) ([aee5c0f](https://github.com/funkadelic/claude-nomad/commit/aee5c0fcdfeae0e44940c862a3201c22bc73943d))
* bump the dev-dependencies group across 1 directory with 3 updates ([#392](https://github.com/funkadelic/claude-nomad/issues/392)) ([f2c1107](https://github.com/funkadelic/claude-nomad/commit/f2c1107a179fc3b1d7d9f89675bf01281d085739))
* bump the prod-dependencies group in /docs-site with 3 updates ([#388](https://github.com/funkadelic/claude-nomad/issues/388)) ([5af66a7](https://github.com/funkadelic/claude-nomad/commit/5af66a7e725ef3dd936cb446280a7dab6c4fd3cb))
* **deps-dev:** bump the dev-dependencies group with 5 updates ([#386](https://github.com/funkadelic/claude-nomad/issues/386)) ([f9b9382](https://github.com/funkadelic/claude-nomad/commit/f9b9382e808a592d235e068a91678e84dd2d518a))

## [0.57.0](https://github.com/funkadelic/claude-nomad/compare/v0.56.2...v0.57.0) (2026-07-03)


### Added

* **docs-site:** add starlight-llms-txt plugin ([#378](https://github.com/funkadelic/claude-nomad/issues/378)) ([0604327](https://github.com/funkadelic/claude-nomad/commit/0604327ffa69abbee0b70183a49416ec14a3306c))
* **sync:** add unified nomad sync command ([#380](https://github.com/funkadelic/claude-nomad/issues/380)) ([e60a05e](https://github.com/funkadelic/claude-nomad/commit/e60a05e62179751652d70e54ba3deb8b6b7c4859))


### Fixed

* **plugin:** tolerate a user-supplied --dry-run in push and sync wrappers ([#381](https://github.com/funkadelic/claude-nomad/issues/381)) ([7ce0a99](https://github.com/funkadelic/claude-nomad/commit/7ce0a99ae53cd8737b5e03bb0f5f730447b1108d))


### Changed

* remove vestigial private-repo guards from workflows ([#383](https://github.com/funkadelic/claude-nomad/issues/383)) ([31e52b8](https://github.com/funkadelic/claude-nomad/commit/31e52b834ca55204dac29fcec6ceee35605f818b))
* scrub internal planning IDs from source and test comments ([#382](https://github.com/funkadelic/claude-nomad/issues/382)) ([b024b7b](https://github.com/funkadelic/claude-nomad/commit/b024b7b1b877af347db7ca1754751ede73b5879f))

## [0.56.2](https://github.com/funkadelic/claude-nomad/compare/v0.56.1...v0.56.2) (2026-07-01)


### Fixed

* **pull:** retain unpushed local work and surface it in the preview ([#376](https://github.com/funkadelic/claude-nomad/issues/376)) ([3f70019](https://github.com/funkadelic/claude-nomad/commit/3f70019c89ccd77726e6330d9623e106bb9ff69c))

  What this means: `nomad pull` no longer discards work you have not pushed yet. Chat sessions, subagent history, and memory files that exist only on this machine now survive a pull, and a synced file you have edited locally (a project's `.planning` notes or its `CLAUDE.md`) is kept instead of being overwritten when it differs from the incoming copy, with a note to push and reconcile. `nomad diff` and `pull --dry-run` now show the count of retained local-only items and the keep-local warning, where before they reported `clean` / `0 collisions`.

## [0.56.1](https://github.com/funkadelic/claude-nomad/compare/v0.56.0...v0.56.1) (2026-06-30)


### Fixed

* **push:** surface recovery hints for subagent-only leak findings ([#373](https://github.com/funkadelic/claude-nomad/issues/373)) ([07d74f8](https://github.com/funkadelic/claude-nomad/commit/07d74f8f1a595767ad651f9e7b3517dcc2e2012a))


### Changed

* **release-please:** add workflow_dispatch for manual trigger ([#374](https://github.com/funkadelic/claude-nomad/issues/374)) ([e4436d7](https://github.com/funkadelic/claude-nomad/commit/e4436d7fc9b8700a088b10e94d424726b1e1b77c))

## [0.56.0](https://github.com/funkadelic/claude-nomad/compare/v0.55.1...v0.56.0) (2026-06-30)


### Added

* **push:** incremental leak scan (scan only new or changed transcripts) ([#368](https://github.com/funkadelic/claude-nomad/issues/368)) ([02c771a](https://github.com/funkadelic/claude-nomad/commit/02c771a680642ca3248a2f0d8e4196f6421dd967))


### Changed

* **push:** extract manifest selection into its own module ([#370](https://github.com/funkadelic/claude-nomad/issues/370)) ([a6960dc](https://github.com/funkadelic/claude-nomad/commit/a6960dcf1d9489791a6810d083021e74a48eec79))
* **push:** split commands.push.ts settings, guards, and steps into modules ([#371](https://github.com/funkadelic/claude-nomad/issues/371)) ([2b5a0a9](https://github.com/funkadelic/claude-nomad/commit/2b5a0a9f53d7af460bd74166018f3011f7b67392))


### Testing

* raise vitest timeouts and cap worker oversubscription to reduce flake ([#372](https://github.com/funkadelic/claude-nomad/issues/372)) ([51083d7](https://github.com/funkadelic/claude-nomad/commit/51083d73c3e581a61a17b0eea6f00f22eb2c176b))

## [0.55.1](https://github.com/funkadelic/claude-nomad/compare/v0.55.0...v0.55.1) (2026-06-29)


### Fixed

* **config:** raise gitleaks scan timeout from 5 min to 15 min ([#367](https://github.com/funkadelic/claude-nomad/issues/367)) ([30e7344](https://github.com/funkadelic/claude-nomad/commit/30e73443be6d58330716418dced44aa6cf772623))
* **doctor:** de-backtrack super-linear regexes and group test hook ([#363](https://github.com/funkadelic/claude-nomad/issues/363)) ([4fdbdaa](https://github.com/funkadelic/claude-nomad/commit/4fdbdaa595d3e62cf87cab8e147da130c574f272))
* **push:** bound gitleaks scans and show dry-run leak-scan spinner ([#365](https://github.com/funkadelic/claude-nomad/issues/365)) ([a04d06a](https://github.com/funkadelic/claude-nomad/commit/a04d06a9624f9fa60d68cc01c69009fb0908e05f))
* **remap:** match Claude Code's transcript-dir path encoder ([#360](https://github.com/funkadelic/claude-nomad/issues/360)) ([77a4835](https://github.com/funkadelic/claude-nomad/commit/77a4835629a04fbf045930b1938b2404f0b00922))


### Documentation

* correct path-encoding rule and note Windows-style paths ([#362](https://github.com/funkadelic/claude-nomad/issues/362)) ([970aae4](https://github.com/funkadelic/claude-nomad/commit/970aae42ebba734a878f9712ac304f0c393b9398))


### Testing

* use specific assertions for length and exit-code checks ([#364](https://github.com/funkadelic/claude-nomad/issues/364)) ([95549d4](https://github.com/funkadelic/claude-nomad/commit/95549d4694e5f0dc09ac1aa13d4240e01cb264f9))


### Dependencies

* **deps-dev:** bump the dev-dependencies group with 6 updates ([#366](https://github.com/funkadelic/claude-nomad/issues/366)) ([70d1057](https://github.com/funkadelic/claude-nomad/commit/70d10578eb8d58010b160b88a6d61eaa9e8405a0))

## [0.55.0](https://github.com/funkadelic/claude-nomad/compare/v0.54.0...v0.55.0) (2026-06-28)


### Added

* **doctor:** warn on misaligned host key when NOMAD_HOST is unset ([#356](https://github.com/funkadelic/claude-nomad/issues/356)) ([a13e833](https://github.com/funkadelic/claude-nomad/commit/a13e833a09636f98f1e9c51e9c41f01a4323dea2))
* **init:** offer to snapshot an existing ~/.claude on init ([#357](https://github.com/funkadelic/claude-nomad/issues/357)) ([92e90b1](https://github.com/funkadelic/claude-nomad/commit/92e90b1977fff51d565fa5d11b3c640790ee1b57))


### Fixed

* make sync warning messages user-friendly ([#345](https://github.com/funkadelic/claude-nomad/issues/345)) ([002f57d](https://github.com/funkadelic/claude-nomad/commit/002f57de240dfb1349742fa4c2b4ac5e51b5f7ba))


### Documentation

* clarify onboarding (two-dir model, session sync, push order) ([#355](https://github.com/funkadelic/claude-nomad/issues/355)) ([396fbb8](https://github.com/funkadelic/claude-nomad/commit/396fbb875b4331800ee74834944da17decbcad92))

## [0.54.0](https://github.com/funkadelic/claude-nomad/compare/v0.53.3...v0.54.0) (2026-06-27)


### Added

* **doctor:** add preflight hardening checks ([#344](https://github.com/funkadelic/claude-nomad/issues/344)) ([551ab16](https://github.com/funkadelic/claude-nomad/commit/551ab16a6c0c6bdf88a51c5dbf5a76f3cd4a7f22))


### Fixed

* **update:** silence npm output on successful self-update ([#342](https://github.com/funkadelic/claude-nomad/issues/342)) ([b7171b9](https://github.com/funkadelic/claude-nomad/commit/b7171b933c6bb9b4578b7e109bb334baa0f147b8))

## [0.53.3](https://github.com/funkadelic/claude-nomad/compare/v0.53.2...v0.53.3) (2026-06-26)


### Changed

* **docs-site:** upgrade to Astro 7 and Starlight 0.41 ([#340](https://github.com/funkadelic/claude-nomad/issues/340)) ([d0ab419](https://github.com/funkadelic/claude-nomad/commit/d0ab4196af16871c1c38f5ce27a5cc6c6f751576))

## [0.53.2](https://github.com/funkadelic/claude-nomad/compare/v0.53.1...v0.53.2) (2026-06-26)


### Fixed

* **security:** close pull-side path-write and push-side scan-bypass vectors ([#339](https://github.com/funkadelic/claude-nomad/issues/339)) ([99f0320](https://github.com/funkadelic/claude-nomad/commit/99f0320d1181333fc00ea983fda7e675377def47))


### Dependencies

* bump actions/checkout from 6.0.3 to 7.0.0 ([#336](https://github.com/funkadelic/claude-nomad/issues/336)) ([6df79cf](https://github.com/funkadelic/claude-nomad/commit/6df79cfcfe9bd5eaa72130d15fdcb074019822a8))
* bump the dev-dependencies group with 3 updates ([#337](https://github.com/funkadelic/claude-nomad/issues/337)) ([dd5a8ea](https://github.com/funkadelic/claude-nomad/commit/dd5a8eaffe70fe96f9d6f0921eaead8c3caf323b))

## [0.53.1](https://github.com/funkadelic/claude-nomad/compare/v0.53.0...v0.53.1) (2026-06-21)


### Testing

* **doctor:** assert okGlyph in verbose tree so release publish passes ([#334](https://github.com/funkadelic/claude-nomad/issues/334)) ([b587e99](https://github.com/funkadelic/claude-nomad/commit/b587e99bcadb4802a6cf9edcc9a139d84b479e86))

## [0.53.0](https://github.com/funkadelic/claude-nomad/compare/v0.52.4...v0.53.0) (2026-06-21)


### Added

* **doctor:** compact default output with --verbose/--all/-v flag ([#327](https://github.com/funkadelic/claude-nomad/issues/327)) ([654dc91](https://github.com/funkadelic/claude-nomad/commit/654dc9174459efe0d89af2b92771bf68057e13a9))


### Changed

* **docs:** add docs-sync gate requiring docs updates with CLI changes ([#328](https://github.com/funkadelic/claude-nomad/issues/328)) ([da2ffe9](https://github.com/funkadelic/claude-nomad/commit/da2ffe9c53824a847bb12d25b7dc879695623c13))
* drop dead exports flagged by fallow and knip; add knip config ([#330](https://github.com/funkadelic/claude-nomad/issues/330)) ([da8bab5](https://github.com/funkadelic/claude-nomad/commit/da8bab52bb9c5e457cda552b46a1dedabb00a805))


### Documentation

* **plugin:** add marketplace description and plugin keywords ([#331](https://github.com/funkadelic/claude-nomad/issues/331)) ([51ce1f8](https://github.com/funkadelic/claude-nomad/commit/51ce1f8604002dd15a9812d0411b5d0ac17e84eb))
* **plugin:** sync plugin and marketplace descriptions ([#332](https://github.com/funkadelic/claude-nomad/issues/332)) ([33c58b2](https://github.com/funkadelic/claude-nomad/commit/33c58b21f0fcb68320cf9c051b67fde119c94b68))
* **site:** add privacy page ([#333](https://github.com/funkadelic/claude-nomad/issues/333)) ([f8f17da](https://github.com/funkadelic/claude-nomad/commit/f8f17da5bcd06d25eb6a26f328133b7083371e99))

## [0.52.4](https://github.com/funkadelic/claude-nomad/compare/v0.52.3...v0.52.4) (2026-06-20)


### Fixed

* **hooks-filter:** detect gsd hook entries with quoted launcher paths ([#325](https://github.com/funkadelic/claude-nomad/issues/325)) ([71d79f4](https://github.com/funkadelic/claude-nomad/commit/71d79f4a1555a3bfcf2537d02cad2f52612cc8fc))

## [0.52.3](https://github.com/funkadelic/claude-nomad/compare/v0.52.2...v0.52.3) (2026-06-20)


### Fixed

* **diff:** strip gsd hook entries from both sides of settings preview ([#323](https://github.com/funkadelic/claude-nomad/issues/323)) ([5d52583](https://github.com/funkadelic/claude-nomad/commit/5d52583b397b70e68ef4fde9d47af83830fe9c77))

## [0.52.2](https://github.com/funkadelic/claude-nomad/compare/v0.52.1...v0.52.2) (2026-06-19)


### Testing

* skip round-trip integration test when gitleaks is absent ([#321](https://github.com/funkadelic/claude-nomad/issues/321)) ([2e57c90](https://github.com/funkadelic/claude-nomad/commit/2e57c907cd56bb45fdd320ad05faa54813cb25b8))

## [0.52.1](https://github.com/funkadelic/claude-nomad/compare/v0.52.0...v0.52.1) (2026-06-19)


### Testing

* integration-test harness and two-host round-trip journey ([#319](https://github.com/funkadelic/claude-nomad/issues/319)) ([baf1f3f](https://github.com/funkadelic/claude-nomad/commit/baf1f3f5d2b0901f1dc960e39fd15dde2870e7af))

## [0.52.0](https://github.com/funkadelic/claude-nomad/compare/v0.51.1...v0.52.0) (2026-06-19)


### Added

* stop syncing gsd-owned hook entries from settings.base.json ([#317](https://github.com/funkadelic/claude-nomad/issues/317)) ([31f5f79](https://github.com/funkadelic/claude-nomad/commit/31f5f79b16245dd792a12a7fc315661c34bae610))

## [0.51.1](https://github.com/funkadelic/claude-nomad/compare/v0.51.0...v0.51.1) (2026-06-18)


### Fixed

* **doctor:** handle diverged settings keys honestly instead of advising blind pull ([#315](https://github.com/funkadelic/claude-nomad/issues/315)) ([39f8148](https://github.com/funkadelic/claude-nomad/commit/39f81480285693e08575f5ab4ecbb8b182eeb233))

## [0.51.0](https://github.com/funkadelic/claude-nomad/compare/v0.50.3...v0.51.0) (2026-06-18)


### Added

* **capture-settings:** direction-aware settings drift detection and capture command ([#314](https://github.com/funkadelic/claude-nomad/issues/314)) ([512c1a2](https://github.com/funkadelic/claude-nomad/commit/512c1a27a3a573b3c2684bae21e577a50a58a098))


### Changed

* **deps:** regenerate package-lock.json ([#312](https://github.com/funkadelic/claude-nomad/issues/312)) ([a80a974](https://github.com/funkadelic/claude-nomad/commit/a80a9740be72a1cad6e7865697548274ff0fbe51))

## [0.50.3](https://github.com/funkadelic/claude-nomad/compare/v0.50.2...v0.50.3) (2026-06-17)


### Fixed

* **gitleaks:** scope tool-output noise allowlist to session transcripts ([#305](https://github.com/funkadelic/claude-nomad/issues/305)) ([ca76680](https://github.com/funkadelic/claude-nomad/commit/ca766803a425d21747f959606d6436989ce249e6))
* **push:** make --redact-all all-or-nothing ([#302](https://github.com/funkadelic/claude-nomad/issues/302)) ([f2cffeb](https://github.com/funkadelic/claude-nomad/commit/f2cffeb9204b68fb046ee55c9768e065272fb431))
* **push:** warn when drop-session/redact target is already in pushed history ([#304](https://github.com/funkadelic/claude-nomad/issues/304)) ([739676f](https://github.com/funkadelic/claude-nomad/commit/739676ffbf1345fc7ff124ac7eafb9802ba09be4))
* **redact:** warn when a finding match is not located in the file ([#310](https://github.com/funkadelic/claude-nomad/issues/310)) ([db1442b](https://github.com/funkadelic/claude-nomad/commit/db1442b311db04944b655ece91a56ef23a39abe1))
* **remap:** make session-transcript mirror copy atomic ([4fc518f](https://github.com/funkadelic/claude-nomad/commit/4fc518fd80ce7fffb56ba2a6d135e6f6b795bc91))
* **utils:** guard deepMerge against prototype pollution ([#299](https://github.com/funkadelic/claude-nomad/issues/299)) ([8e57539](https://github.com/funkadelic/claude-nomad/commit/8e575393a320386dd7329aab8071fd84557ec4e9))


### Changed

* **config:** centralize path-map.json shape validation ([#306](https://github.com/funkadelic/claude-nomad/issues/306)) ([88edda3](https://github.com/funkadelic/claude-nomad/commit/88edda3f45954d4dc89d65e2ec55a7d9d5b6b3f8))
* **dispatch:** share argv token-parser primitives ([#307](https://github.com/funkadelic/claude-nomad/issues/307)) ([9f62b51](https://github.com/funkadelic/claude-nomad/commit/9f62b5156bbc3b7e03f8a81fe0f844cbeb1da3fa))
* **doctor:** rename repository check module to git-state ([#309](https://github.com/funkadelic/claude-nomad/issues/309)) ([b6a0d5c](https://github.com/funkadelic/claude-nomad/commit/b6a0d5c8461c2f63af7d77464db9558271d46f46))
* **utils:** dedup backup helpers and document lock/exit conventions ([#308](https://github.com/funkadelic/claude-nomad/issues/308)) ([4c2d59d](https://github.com/funkadelic/claude-nomad/commit/4c2d59d97c875851733175e4b4346e5714c48a32))


### Documentation

* **recovery:** reflect session-scoped allowlist and redact no-match warning ([#311](https://github.com/funkadelic/claude-nomad/issues/311)) ([7faf564](https://github.com/funkadelic/claude-nomad/commit/7faf5647d7dfd30822950d687fd8be15b5c49910))


### Testing

* **push:** add full-pipeline cmdPush E2E against real git and gitleaks ([#303](https://github.com/funkadelic/claude-nomad/issues/303)) ([3c01262](https://github.com/funkadelic/claude-nomad/commit/3c012629e7b99dcf4c5e679d93acb353ee6c3409))

## [0.50.2](https://github.com/funkadelic/claude-nomad/compare/v0.50.1...v0.50.2) (2026-06-15)


### Fixed

* **push:** skip gsd-dropped hooks and agents from shared push ([#295](https://github.com/funkadelic/claude-nomad/issues/295)) ([b8f6665](https://github.com/funkadelic/claude-nomad/commit/b8f66658dd47dac40bfafd9899206a481d04a87a))


### Dependencies

* bump SonarSource/sonarqube-scan-action from 8.1.0 to 8.2.0 ([#297](https://github.com/funkadelic/claude-nomad/issues/297)) ([fdb681c](https://github.com/funkadelic/claude-nomad/commit/fdb681c4d346b9bd82b34fe6d9dee2d202186473))
* bump the dev-dependencies group with 5 updates ([#298](https://github.com/funkadelic/claude-nomad/issues/298)) ([0909a02](https://github.com/funkadelic/claude-nomad/commit/0909a025b698162c7a695354465046973ee93ab4))

## [0.50.1](https://github.com/funkadelic/claude-nomad/compare/v0.50.0...v0.50.1) (2026-06-12)


### Changed

* **doctor:** tidy summary verdict and dependency-version lines ([#289](https://github.com/funkadelic/claude-nomad/issues/289)) ([43d38a7](https://github.com/funkadelic/claude-nomad/commit/43d38a7bbf1780cd0e1e1b5e6bd85f9d75de7630))


### Documentation

* **hero:** plain-language status rows, drop gsd-owned files ([#291](https://github.com/funkadelic/claude-nomad/issues/291)) ([c144b0d](https://github.com/funkadelic/claude-nomad/commit/c144b0d01eea801d39b012ad3d4b3780d2ffafd1))
* **how-it-works:** use neutral sharedDirs example, not a gsd dir ([#292](https://github.com/funkadelic/claude-nomad/issues/292)) ([e000ecf](https://github.com/funkadelic/claude-nomad/commit/e000ecf67e814855d09c664b9dae6ce5d8287a97))
* **recipes:** add recipes page with example configs ([#293](https://github.com/funkadelic/claude-nomad/issues/293)) ([c339372](https://github.com/funkadelic/claude-nomad/commit/c3393723062bd9e639acff31e5236a9ff2ac2802))

## [0.50.0](https://github.com/funkadelic/claude-nomad/compare/v0.49.0...v0.50.0) (2026-06-11)


### Added

* **extras-sync:** overlay .planning sync so repo-only files survive ([#283](https://github.com/funkadelic/claude-nomad/issues/283)) ([8ba7e13](https://github.com/funkadelic/claude-nomad/commit/8ba7e1372a973b5d0434e7180595ddfaff2369e0))
* **pull:** self-heal unmerged-index wedge with no active rebase ([#286](https://github.com/funkadelic/claude-nomad/issues/286)) ([977534c](https://github.com/funkadelic/claude-nomad/commit/977534c56c6160e81a835189db21913424a20242))
* **sync:** stop double-managing gsd-owned hooks, agents, and skills ([#285](https://github.com/funkadelic/claude-nomad/issues/285)) ([aabfd8a](https://github.com/funkadelic/claude-nomad/commit/aabfd8a96ab80dc998b8df27d64f98ceaa33ec49))


### Documentation

* add GSD-aware sync page and document plugin minimum CLI version ([#287](https://github.com/funkadelic/claude-nomad/issues/287)) ([6ac4320](https://github.com/funkadelic/claude-nomad/commit/6ac4320dca12f959bd6329f0e1c813408a3b9c6a))
* **plugin:** clarify CLI-subcommand wording in version-floor note ([#288](https://github.com/funkadelic/claude-nomad/issues/288)) ([d45adee](https://github.com/funkadelic/claude-nomad/commit/d45adeed8d01515e6cb94f6ac72feced2fb31a52))

## [0.49.0](https://github.com/funkadelic/claude-nomad/compare/v0.48.0...v0.49.0) (2026-06-10)


### Added

* **plugin:** add companion Claude Code plugin ([#281](https://github.com/funkadelic/claude-nomad/issues/281)) ([af85994](https://github.com/funkadelic/claude-nomad/commit/af859940453b6f9419d26072be4b0e04aaea1e8f))

## [0.48.0](https://github.com/funkadelic/claude-nomad/compare/v0.47.1...v0.48.0) (2026-06-09)


### Added

* **push:** surface changed shared config in push output ([#278](https://github.com/funkadelic/claude-nomad/issues/278)) ([4774661](https://github.com/funkadelic/claude-nomad/commit/477466138e203f861e60c72cb6522f25393b3987))
* **update:** frame update output and report new version ([#279](https://github.com/funkadelic/claude-nomad/issues/279)) ([9342de1](https://github.com/funkadelic/claude-nomad/commit/9342de1187db1fd115cc73cb2b516a9477b67a54))

## [0.47.1](https://github.com/funkadelic/claude-nomad/compare/v0.47.0...v0.47.1) (2026-06-09)


### Fixed

* **extras:** preserve host-local deny-set files on .claude pull ([#276](https://github.com/funkadelic/claude-nomad/issues/276)) ([3742c3e](https://github.com/funkadelic/claude-nomad/commit/3742c3e4067c1c986e7f182011581d4c867847b0))

## [0.47.0](https://github.com/funkadelic/claude-nomad/compare/v0.46.0...v0.47.0) (2026-06-09)


### Added

* **extras:** add .claude as a supported per-project extra ([#274](https://github.com/funkadelic/claude-nomad/issues/274)) ([41a79a3](https://github.com/funkadelic/claude-nomad/commit/41a79a3fa9963f2ade76ec4d89d880d9634bb0d2))


### Changed

* remove orphaned shared/ folder from package ([#267](https://github.com/funkadelic/claude-nomad/issues/267)) ([93e4119](https://github.com/funkadelic/claude-nomad/commit/93e411951df4aa600e94da8d9db4298129ad1fa2))


### Documentation

* **extras:** document .claude extra in security, features, and recovery pages ([#275](https://github.com/funkadelic/claude-nomad/issues/275)) ([232016c](https://github.com/funkadelic/claude-nomad/commit/232016c5cb14988fb3fe8dd3f1f558d49789fffb))
* **faq:** explain unmapped local projects in nomad doctor ([#273](https://github.com/funkadelic/claude-nomad/issues/273)) ([6c2e9d4](https://github.com/funkadelic/claude-nomad/commit/6c2e9d475decb8cea3e159a3047f5f9daff24785))


### Dependencies

* bump @types/node in the dev-dependencies group ([#272](https://github.com/funkadelic/claude-nomad/issues/272)) ([951471e](https://github.com/funkadelic/claude-nomad/commit/951471e0879eee0e10756f67a9e58554dce96c52))
* bump actions/checkout from 6.0.2 to 6.0.3 ([#269](https://github.com/funkadelic/claude-nomad/issues/269)) ([21b7490](https://github.com/funkadelic/claude-nomad/commit/21b7490b273bfe22aa76216edc5de44a49b57c59))
* bump codecov/codecov-action from 6.0.1 to 7.0.0 ([#270](https://github.com/funkadelic/claude-nomad/issues/270)) ([905d468](https://github.com/funkadelic/claude-nomad/commit/905d46832e6d52c825419be39fac08d5408de39f))
* bump github/codeql-action from 4.36.0 to 4.36.2 ([#271](https://github.com/funkadelic/claude-nomad/issues/271)) ([6ff50c7](https://github.com/funkadelic/claude-nomad/commit/6ff50c76d3ddc9e0cd8247f572288b722cd588b5))

## [0.46.0](https://github.com/funkadelic/claude-nomad/compare/v0.45.0...v0.46.0) (2026-06-08)


### Added

* **doctor:** show a progress spinner while checks run ([#266](https://github.com/funkadelic/claude-nomad/issues/266)) ([148ee4d](https://github.com/funkadelic/claude-nomad/commit/148ee4dba75224a3d98059f48130c0bc4daab55f))
* **recovery:** show masked secret context in push recovery prompts ([#263](https://github.com/funkadelic/claude-nomad/issues/263)) ([d1de449](https://github.com/funkadelic/claude-nomad/commit/d1de449c183943a9e8efbadc354f20b7a6408c57))


### Fixed

* **links:** skip dry-run create event for already-correct symlinks ([#261](https://github.com/funkadelic/claude-nomad/issues/261)) ([4e32146](https://github.com/funkadelic/claude-nomad/commit/4e321463254d336786d4d7397ae0a0fdeb3274ae))


### Changed

* **summary:** drop glyph and "summary:" prefix from grouped-tree row ([#265](https://github.com/funkadelic/claude-nomad/issues/265)) ([5e87a18](https://github.com/funkadelic/claude-nomad/commit/5e87a183272ca3de27a80c0fd9e66089b11a4c64))


### Testing

* **recovery:** correct two inaccurate comments in recovery context tests ([#264](https://github.com/funkadelic/claude-nomad/issues/264)) ([371c43d](https://github.com/funkadelic/claude-nomad/commit/371c43dc6873b9c1d81ef477f535c47f47826e97))

## [0.45.0](https://github.com/funkadelic/claude-nomad/compare/v0.44.1...v0.45.0) (2026-06-07)


### Added

* **doctor:** warn when settings.json drifts from the base+host merge ([#259](https://github.com/funkadelic/claude-nomad/issues/259)) ([6401732](https://github.com/funkadelic/claude-nomad/commit/6401732199aa9f883de78b15b323ec4dfecf8d3f))


### Changed

* **gitleaks:** allowlist SSH key fingerprints in signature output ([#257](https://github.com/funkadelic/claude-nomad/issues/257)) ([ca310aa](https://github.com/funkadelic/claude-nomad/commit/ca310aa7f3a23b152ed149224400d60332ada037))


### Testing

* kill mutation survivors from the full Stryker sweep ([#260](https://github.com/funkadelic/claude-nomad/issues/260)) ([314e315](https://github.com/funkadelic/claude-nomad/commit/314e31587cb97e0fdf5b410587bb0ca64a2e46d5))

## [0.44.1](https://github.com/funkadelic/claude-nomad/compare/v0.44.0...v0.44.1) (2026-06-06)


### Fixed

* **config:** read HOME from process.env before os.homedir() ([#255](https://github.com/funkadelic/claude-nomad/issues/255)) ([2d5d679](https://github.com/funkadelic/claude-nomad/commit/2d5d67930196bd33f68de608385d4254f203f758))
* **output:** list per-item lines without info glyph ([#251](https://github.com/funkadelic/claude-nomad/issues/251)) ([bdbebee](https://github.com/funkadelic/claude-nomad/commit/bdbebee506d69eeffc91d609c44110f5d4f38e25))


### Changed

* **config:** resolve HOME-derived paths at call time ([#254](https://github.com/funkadelic/claude-nomad/issues/254)) ([db007fc](https://github.com/funkadelic/claude-nomad/commit/db007fceb92c435ad8c0149119691fdbdb6d9aaa))


### Documentation

* mark the HOME-isolation mutation-testing limitation resolved ([#256](https://github.com/funkadelic/claude-nomad/issues/256)) ([83f462d](https://github.com/funkadelic/claude-nomad/commit/83f462d51b991f3ecc7ce853c4694163fbb0b859))


### Testing

* add Stryker mutation-testing toolchain and prune zero-kill test ([#253](https://github.com/funkadelic/claude-nomad/issues/253)) ([c7339f1](https://github.com/funkadelic/claude-nomad/commit/c7339f11dd1dc28fa8fa73f744805dc0ca005855))

## [0.44.0](https://github.com/funkadelic/claude-nomad/compare/v0.43.0...v0.44.0) (2026-06-05)


### Added

* **eject:** add nomad eject offboarding command ([#250](https://github.com/funkadelic/claude-nomad/issues/250)) ([9b3c69f](https://github.com/funkadelic/claude-nomad/commit/9b3c69fb47dad561dee4beaed6ed55c172a0115a))


### Fixed

* **docs-site:** restore aside and GFM table rendering on .mdx pages ([#247](https://github.com/funkadelic/claude-nomad/issues/247)) ([5ccbb27](https://github.com/funkadelic/claude-nomad/commit/5ccbb27e294ccfccd46f842250a88673692894a3))


### Testing

* **pull:** freeze clock in freshStrandedBranch collision test ([#249](https://github.com/funkadelic/claude-nomad/issues/249)) ([e32b444](https://github.com/funkadelic/claude-nomad/commit/e32b444ceae38868d730fb45241cde6d04faf803))

## [0.43.0](https://github.com/funkadelic/claude-nomad/compare/v0.42.0...v0.43.0) (2026-06-05)


### Added

* **doctor:** summary verdict and output UX improvements ([#244](https://github.com/funkadelic/claude-nomad/issues/244)) ([46a8339](https://github.com/funkadelic/claude-nomad/commit/46a83394d1ff503db8dccb5a8b0ad59190da44cb))
* **doctor:** warn on hooks that break under symlinked dirs without --preserve-symlinks-main ([#246](https://github.com/funkadelic/claude-nomad/issues/246)) ([d9a4d20](https://github.com/funkadelic/claude-nomad/commit/d9a4d20b034920fe6fa4b1432d81fef361e6fbd2))


### Documentation

* add features overview to README and feature tour page to docs site ([#242](https://github.com/funkadelic/claude-nomad/issues/242)) ([e45d63f](https://github.com/funkadelic/claude-nomad/commit/e45d63f9d78aef5fa9a7a2b243584e96e1e17aaf))
* **faq:** add entry for symlink-broken relative requires in hooks ([#245](https://github.com/funkadelic/claude-nomad/issues/245)) ([fa994fb](https://github.com/funkadelic/claude-nomad/commit/fa994fb9ded981f419623dba3f50cc0cd812f986))

## [0.42.0](https://github.com/funkadelic/claude-nomad/compare/v0.41.0...v0.42.0) (2026-06-04)


### Added

* **pull:** add --force-remote recovery for wedged repos ([#241](https://github.com/funkadelic/claude-nomad/issues/241)) ([3425bc4](https://github.com/funkadelic/claude-nomad/commit/3425bc44e7a0c83335f5c170401619ff07ef0592))


### Fixed

* **preview:** drop /dev/null lines and key-order diff noise ([#237](https://github.com/funkadelic/claude-nomad/issues/237)) ([2a3271c](https://github.com/funkadelic/claude-nomad/commit/2a3271c637f467a07c64c4fd8c381dd042c10e9c))


### Documentation

* **faq:** add FAQ ([#240](https://github.com/funkadelic/claude-nomad/issues/240)) ([9150c97](https://github.com/funkadelic/claude-nomad/commit/9150c97a4f760dbb7ca3fd5a59657a3f34838aac))
* **faq:** add FAQ page with push-then-pull order of operations ([#239](https://github.com/funkadelic/claude-nomad/issues/239)) ([a0198ac](https://github.com/funkadelic/claude-nomad/commit/a0198ac1b77b87bbeef4f2dd3d11678ed58cb376))

## [0.41.0](https://github.com/funkadelic/claude-nomad/compare/v0.40.0...v0.41.0) (2026-06-03)


### Added

* **diff:** render diff and pull --dry-run as a glyph-free tree ([#236](https://github.com/funkadelic/claude-nomad/issues/236)) ([6cf1aff](https://github.com/funkadelic/claude-nomad/commit/6cf1aff60f7ac5710c990fb303c6408c0b07ff66))
* **spinner:** animate remap sync, fix stray frames ([#234](https://github.com/funkadelic/claude-nomad/issues/234)) ([5a71563](https://github.com/funkadelic/claude-nomad/commit/5a715637c8ab43ab2d536353f55512abe15cfdd3))

## [0.40.0](https://github.com/funkadelic/claude-nomad/compare/v0.39.0...v0.40.0) (2026-06-03)


### Added

* **spinner:** animate long-running operations ([#233](https://github.com/funkadelic/claude-nomad/issues/233)) ([e6755c3](https://github.com/funkadelic/claude-nomad/commit/e6755c3e5e86b52cbc5f996e9c5aee9d79da4574))


### Changed

* **docs-site:** build gate, link validation, and page metadata ([#231](https://github.com/funkadelic/claude-nomad/issues/231)) ([d4ad8ec](https://github.com/funkadelic/claude-nomad/commit/d4ad8ec0c414a91153a584156ccee2b32d824360))

## [0.39.0](https://github.com/funkadelic/claude-nomad/compare/v0.38.1...v0.39.0) (2026-06-02)


### Added

* **doctor:** group version checks into Nomad + Dependency sections ([#228](https://github.com/funkadelic/claude-nomad/issues/228)) ([08e8bf7](https://github.com/funkadelic/claude-nomad/commit/08e8bf79a730f1e7f025a1c2ad9dd406f586b05e))


### Documentation

* **how-it-works:** render repo-layout trees with FileTree ([#229](https://github.com/funkadelic/claude-nomad/issues/229)) ([b52de15](https://github.com/funkadelic/claude-nomad/commit/b52de152416ac5dabb650a1970b53a3b45262396))

## [0.38.1](https://github.com/funkadelic/claude-nomad/compare/v0.38.0...v0.38.1) (2026-06-02)


### Fixed

* **docs:** base-qualify internal links so they resolve under /claude-nomad ([#222](https://github.com/funkadelic/claude-nomad/issues/222)) ([8cff369](https://github.com/funkadelic/claude-nomad/commit/8cff3691687d07eb4c0f54f9f7fdbf680342c2e4))


### Changed

* adopt fallow analyzer config ([#227](https://github.com/funkadelic/claude-nomad/issues/227)) ([ebf7ca0](https://github.com/funkadelic/claude-nomad/commit/ebf7ca0aa05510fa9edde5f408e951b7bfec05ab))
* break import cycles and trim unused exports ([#225](https://github.com/funkadelic/claude-nomad/issues/225)) ([1808539](https://github.com/funkadelic/claude-nomad/commit/180853964c1d09153b3c9e1272255e2a753bd6d3))
* **tests:** don't cancel in-progress push:main coverage runs ([#226](https://github.com/funkadelic/claude-nomad/issues/226)) ([3164283](https://github.com/funkadelic/claude-nomad/commit/31642839a5be85e3e9a966411bf5b839226616e8))


### Documentation

* document ALWAYS_NEVER_SYNC credential hard-block in docs-site ([#224](https://github.com/funkadelic/claude-nomad/issues/224)) ([8904a4a](https://github.com/funkadelic/claude-nomad/commit/8904a4a8685f555e399dd394b825018e2055d373))

## [0.38.0](https://github.com/funkadelic/claude-nomad/compare/v0.37.0...v0.38.0) (2026-06-02)


### Added

* non-interactive gitleaks allowlist (nomad allow, push --allow/--allow-all) ([#220](https://github.com/funkadelic/claude-nomad/issues/220)) ([c6cc5eb](https://github.com/funkadelic/claude-nomad/commit/c6cc5ebec5dd15cd1aba74dd3627d18c39c8b8c4))

## [0.37.0](https://github.com/funkadelic/claude-nomad/compare/v0.36.0...v0.37.0) (2026-06-02)


### Added

* **docs:** create documentation site  ([#216](https://github.com/funkadelic/claude-nomad/issues/216)) ([6b9a2b0](https://github.com/funkadelic/claude-nomad/commit/6b9a2b0ae8658f6770aaeb779da1b8d8c18bf18c))


### Fixed

* **docs:** base-qualify landing page hero links ([#217](https://github.com/funkadelic/claude-nomad/issues/217)) ([67f279c](https://github.com/funkadelic/claude-nomad/commit/67f279cf66073986a5d51192403fa568e10cdd00))
* **push:** close gitleaks leak-recovery coverage gaps ([#218](https://github.com/funkadelic/claude-nomad/issues/218)) ([2e6b53c](https://github.com/funkadelic/claude-nomad/commit/2e6b53c86ce0d76c88da7d7d8ad8f33a2fed4c37))


### Changed

* **deps-dev:** bump the dev-dependencies group with 7 updates ([#214](https://github.com/funkadelic/claude-nomad/issues/214)) ([41c48d1](https://github.com/funkadelic/claude-nomad/commit/41c48d1e74ff02377046cdb8e7b165a762e1c242))


### Documentation

* docs-site accuracy, theming, and fork-era terminology cleanup ([#219](https://github.com/funkadelic/claude-nomad/issues/219)) ([a50c9a4](https://github.com/funkadelic/claude-nomad/commit/a50c9a4c2e2c7df268eef25421c506d8f5da1681))

## [0.36.0](https://github.com/funkadelic/claude-nomad/compare/v0.35.0...v0.36.0) (2026-06-01)


### Added

* **doctor:** require an HTTP fetcher (curl or wget) for the version check ([#210](https://github.com/funkadelic/claude-nomad/issues/210)) ([96b5a53](https://github.com/funkadelic/claude-nomad/commit/96b5a532e688cca9acebb1c6780d4106b2f21f5b))


### Changed

* **backup:** route backup-path writers through BACKUP_BASE ([#211](https://github.com/funkadelic/claude-nomad/issues/211)) ([7033c29](https://github.com/funkadelic/claude-nomad/commit/7033c29c9af76db029f44d0f1717ea1831ba122e))
* **tests:** label the test matrix jobs with the Node version ([#208](https://github.com/funkadelic/claude-nomad/issues/208)) ([3ada7e1](https://github.com/funkadelic/claude-nomad/commit/3ada7e12f38fc43f517842435b46c967c9312b25))


### Documentation

* **hero:** add hooks/, align glyph + terminal, tighten spacing ([#213](https://github.com/funkadelic/claude-nomad/issues/213)) ([d0bf93f](https://github.com/funkadelic/claude-nomad/commit/d0bf93f93fb21f65b8c5893b70bacbbf05d8ebe6))
* refresh contributor and user docs for recent changes ([#212](https://github.com/funkadelic/claude-nomad/issues/212)) ([d909097](https://github.com/funkadelic/claude-nomad/commit/d9090977fdf445316128ca9a0fefdec966105b58))

## [0.35.0](https://github.com/funkadelic/claude-nomad/compare/v0.34.1...v0.35.0) (2026-05-31)


### Added

* **clean:** prune old backups via nomad clean --backups ([#207](https://github.com/funkadelic/claude-nomad/issues/207)) ([ed9149d](https://github.com/funkadelic/claude-nomad/commit/ed9149d549fa87122238ddc7deb3c402555f62a6))
* **doctor:** warn on ESM/CommonJS hook module-scope mismatch ([#206](https://github.com/funkadelic/claude-nomad/issues/206)) ([451a3c3](https://github.com/funkadelic/claude-nomad/commit/451a3c380bb4fc0cb6d6bf6fc2e51c69ca20c159))


### Changed

* remove dead code left by recent refactors ([#204](https://github.com/funkadelic/claude-nomad/issues/204)) ([c956f29](https://github.com/funkadelic/claude-nomad/commit/c956f291653141512ddc96fbca66d9512dab1377))

## [0.34.1](https://github.com/funkadelic/claude-nomad/compare/v0.34.0...v0.34.1) (2026-05-31)


### Fixed

* **dist:** bundle bin to dist/nomad.mjs so global install works ([#202](https://github.com/funkadelic/claude-nomad/issues/202)) ([146813b](https://github.com/funkadelic/claude-nomad/commit/146813b16e67f8168fa4550b40db4ac6dc3238ec))

## [0.34.0](https://github.com/funkadelic/claude-nomad/compare/v0.33.0...v0.34.0) (2026-05-31)


### ⚠ BREAKING CHANGES

* `nomad update` no longer self-updates via git/fork (it runs only `npm update -g claude-nomad`) and the `--push-origin` flag is removed. `nomad init` now requires the GitHub CLI (`gh`) on first-host setup when REPO_HOME has no `origin` remote.

### Added

* **push:** gitleaks allowlist base+overlay merge ([#201](https://github.com/funkadelic/claude-nomad/issues/201)) ([f6f2e8c](https://github.com/funkadelic/claude-nomad/commit/f6f2e8c62ef868b33f560170ddd8c60122eac4cb))
* standalone-repo onboarding as the default, retire fork model ([#199](https://github.com/funkadelic/claude-nomad/issues/199)) ([8d38df9](https://github.com/funkadelic/claude-nomad/commit/8d38df909c36eeda085f8d4eb78e706c4ad2f115))

## [0.33.0](https://github.com/funkadelic/claude-nomad/compare/v0.32.4...v0.33.0) (2026-05-30)


### Added

* **dist:** run bin under node native type-stripping, drop tsx ([#198](https://github.com/funkadelic/claude-nomad/issues/198)) ([79b437d](https://github.com/funkadelic/claude-nomad/commit/79b437d8fee69d4f0f25394de9236f7c67289291))
* **help:** show CLI version at the top of default help ([#196](https://github.com/funkadelic/claude-nomad/issues/196)) ([f095d35](https://github.com/funkadelic/claude-nomad/commit/f095d354273122bc530aac5f486fdb9ad771341e))

## [0.32.4](https://github.com/funkadelic/claude-nomad/compare/v0.32.3...v0.32.4) (2026-05-30)


### Fixed

* **push:** honor drop-wins for allow in recovery dispatch ([#194](https://github.com/funkadelic/claude-nomad/issues/194)) ([9731ecf](https://github.com/funkadelic/claude-nomad/commit/9731ecf9b3d65a6f10fd3e7fc8e520f839640b25))

## [0.32.3](https://github.com/funkadelic/claude-nomad/compare/v0.32.2...v0.32.3) (2026-05-30)


### Fixed

* **push:** hard-block sensitive never-sync files under extras ([#191](https://github.com/funkadelic/claude-nomad/issues/191)) ([6509387](https://github.com/funkadelic/claude-nomad/commit/6509387b5724d13e8aa2122eb99cdd80e58da2ee))

## [0.32.2](https://github.com/funkadelic/claude-nomad/compare/v0.32.1...v0.32.2) (2026-05-30)


### Fixed

* **remap:** reject path-traversal in path-map logical keys ([#190](https://github.com/funkadelic/claude-nomad/issues/190)) ([1526fbb](https://github.com/funkadelic/claude-nomad/commit/1526fbbbb7c6beb258d882c1c26cd45447ab226b))


### Changed

* **sonar:** source projectVersion from package.json at scan time ([#188](https://github.com/funkadelic/claude-nomad/issues/188)) ([c00dd6a](https://github.com/funkadelic/claude-nomad/commit/c00dd6a5135a8753d56cf4165cf5b9782c9bde3e))

## [0.32.1](https://github.com/funkadelic/claude-nomad/compare/v0.32.0...v0.32.1) (2026-05-30)


### Fixed

* **redact:** make applyRedactions overlap-safe ([#186](https://github.com/funkadelic/claude-nomad/issues/186)) ([8da07d1](https://github.com/funkadelic/claude-nomad/commit/8da07d1ef58b7f6596ca479a3c57863fc75f35bb))

## [0.32.0](https://github.com/funkadelic/claude-nomad/compare/v0.31.0...v0.32.0) (2026-05-30)


### Added

* **adopt:** add nomad adopt for pre-existing local dirs ([#185](https://github.com/funkadelic/claude-nomad/issues/185)) ([251d5b7](https://github.com/funkadelic/claude-nomad/commit/251d5b71569315cbcf6ae073e29faecb4dbe5aa2))


### Documentation

* **readme:** note synced skills carry shims, not the tool engine ([#183](https://github.com/funkadelic/claude-nomad/issues/183)) ([695ba02](https://github.com/funkadelic/claude-nomad/commit/695ba029a92f397a1469ca1cf5f782e0b5bcecac))

## [0.31.0](https://github.com/funkadelic/claude-nomad/compare/v0.30.0...v0.31.0) (2026-05-29)


### Added

* **push:** interactive secret recovery on push and nomad redact ([#181](https://github.com/funkadelic/claude-nomad/issues/181)) ([4931e27](https://github.com/funkadelic/claude-nomad/commit/4931e27ba30998a02b123c71edc1315069c9181a))


### Changed

* **gitleaks:** allowlist SonarCloud issue-key tool-output noise in synced transcripts ([#179](https://github.com/funkadelic/claude-nomad/issues/179)) ([0f7d816](https://github.com/funkadelic/claude-nomad/commit/0f7d8161d4de3379cd6a4db00482f560c8b3f280))
* **settings-drift:** author PRs via app token and make regen idempotent ([#182](https://github.com/funkadelic/claude-nomad/issues/182)) ([062397c](https://github.com/funkadelic/claude-nomad/commit/062397c565926471eccc8e75f72d1ccf2e5cc8c0))

## [0.30.0](https://github.com/funkadelic/claude-nomad/compare/v0.29.1...v0.30.0) (2026-05-29)


### Added

* **doctor:** report gh and curl presence in Version Checks ([#175](https://github.com/funkadelic/claude-nomad/issues/175)) ([5163833](https://github.com/funkadelic/claude-nomad/commit/516383301dbd9c64cfc8f1c7a654655b61c29280))


### Changed

* widen npm-publish smoke-test propagation window ([#176](https://github.com/funkadelic/claude-nomad/issues/176)) ([f8b1eef](https://github.com/funkadelic/claude-nomad/commit/f8b1eef18dcee91fb894d2036c42356f82c76f79))

## [0.29.1](https://github.com/funkadelic/claude-nomad/compare/v0.29.0...v0.29.1) (2026-05-29)


### Fixed

* **doctor:** degrade gitleaks-absent probe to WARN, not FAIL ([#173](https://github.com/funkadelic/claude-nomad/issues/173)) ([320bb8a](https://github.com/funkadelic/claude-nomad/commit/320bb8a5d6f6c1f02207be8e186fe678f8e6f8bd))

## [0.29.0](https://github.com/funkadelic/claude-nomad/compare/v0.28.0...v0.29.0) (2026-05-29)


### Added

* sync hook scripts and tool support dirs across hosts ([#171](https://github.com/funkadelic/claude-nomad/issues/171)) ([e340fd2](https://github.com/funkadelic/claude-nomad/commit/e340fd221882f9107f4e10c3a64ccd7be4061a14))

## [0.28.0](https://github.com/funkadelic/claude-nomad/compare/v0.27.0...v0.28.0) (2026-05-28)


### Added

* **doctor:** settings schema drift tooling (auto-sync PR + --check-schema) ([#168](https://github.com/funkadelic/claude-nomad/issues/168)) ([ac4ac21](https://github.com/funkadelic/claude-nomad/commit/ac4ac21f90148d7261b0b907bfdad43b3758f9fd))


### Fixed

* **doctor:** resync KNOWN_SETTINGS_KEYS with official settings schema ([#166](https://github.com/funkadelic/claude-nomad/issues/166)) ([2b453e1](https://github.com/funkadelic/claude-nomad/commit/2b453e18c18520dd0a4df035ace3825709097bc1))
* drop-session scrub hint and README rendering/layout fixes ([#165](https://github.com/funkadelic/claude-nomad/issues/165)) ([0840ab4](https://github.com/funkadelic/claude-nomad/commit/0840ab408b72174b23532a0ea32c27df522cfe39))

## [0.27.0](https://github.com/funkadelic/claude-nomad/compare/v0.26.2...v0.27.0) (2026-05-28)


### Added

* **output:** grouped tree output for push/pull and dry-run leak preview ([#163](https://github.com/funkadelic/claude-nomad/issues/163)) ([fff6f1e](https://github.com/funkadelic/claude-nomad/commit/fff6f1e28116b072ee4eceda36d87c13f4c1bc1c))

## [0.26.2](https://github.com/funkadelic/claude-nomad/compare/v0.26.1...v0.26.2) (2026-05-28)


### Fixed

* **gitleaks:** condense push output and group doctor check-shared layout ([#161](https://github.com/funkadelic/claude-nomad/issues/161)) ([d9e5758](https://github.com/funkadelic/claude-nomad/commit/d9e57589f616e70b8e2d6249c957af55a25a578b))

## [0.26.1](https://github.com/funkadelic/claude-nomad/compare/v0.26.0...v0.26.1) (2026-05-27)


### Fixed

* **preview:** replace diffJsonStrings parallel walk with jsdiff LCS line diff ([#159](https://github.com/funkadelic/claude-nomad/issues/159)) ([d9c0dca](https://github.com/funkadelic/claude-nomad/commit/d9c0dcae7b417d069e826ce3b825e9f23115ba2d))
* **remap:** fail closed on path-map collisions in remapPush before any write ([#156](https://github.com/funkadelic/claude-nomad/issues/156)) ([db33157](https://github.com/funkadelic/claude-nomad/commit/db33157faa02b5439278ae4e92a02bd671faee72))


### Changed

* **codeql:** skip analysis on release-please PR branches ([#160](https://github.com/funkadelic/claude-nomad/issues/160)) ([2bfed46](https://github.com/funkadelic/claude-nomad/commit/2bfed463ccd76f6331e5ab775bbd5d19df2898e9))
* **tests:** skip PR-time test matrix on release-please PR branches ([#158](https://github.com/funkadelic/claude-nomad/issues/158)) ([222e27b](https://github.com/funkadelic/claude-nomad/commit/222e27b2643382136505f72e148c17c7ecb7a08f))

## [0.26.0](https://github.com/funkadelic/claude-nomad/compare/v0.25.5...v0.26.0) (2026-05-27)


### Added

* **doctor:** readability pass on doctor output ([#154](https://github.com/funkadelic/claude-nomad/issues/154)) ([d4bb912](https://github.com/funkadelic/claude-nomad/commit/d4bb912180dbae8e12dfafb4ddd71abb54d0d441))

## [0.25.5](https://github.com/funkadelic/claude-nomad/compare/v0.25.4...v0.25.5) (2026-05-27)


### Fixed

* **gh-actions:** distinguish probe errors from not-authed ([#153](https://github.com/funkadelic/claude-nomad/issues/153)) ([14f11df](https://github.com/funkadelic/claude-nomad/commit/14f11df208e7996ddd92ffb79c14cd34707b552c))


### Changed

* **eslint:** gate on cognitive complexity, demote line cap to advisory ([#151](https://github.com/funkadelic/claude-nomad/issues/151)) ([43c8130](https://github.com/funkadelic/claude-nomad/commit/43c81309759247f2bca4b90358bf88667e778724))
* resolve SonarCloud code-smell findings ([#152](https://github.com/funkadelic/claude-nomad/issues/152)) ([497ab64](https://github.com/funkadelic/claude-nomad/commit/497ab646bd56c11c695957400322c4c802a73b1d))


### Documentation

* lint and wrap Markdown, refresh badges, document --version ([#149](https://github.com/funkadelic/claude-nomad/issues/149)) ([a8b2636](https://github.com/funkadelic/claude-nomad/commit/a8b2636a7e54f0384b5d0d0a931adf29d2a3a8ac))

## [0.25.4](https://github.com/funkadelic/claude-nomad/compare/v0.25.3...v0.25.4) (2026-05-27)


### Documentation

* **readme:** clarify setup docs, reduce jargon, add $ command prompts ([#147](https://github.com/funkadelic/claude-nomad/issues/147)) ([d590833](https://github.com/funkadelic/claude-nomad/commit/d590833e9a2cc1503651b2a4468ca6e8269fd57c))

## [0.25.3](https://github.com/funkadelic/claude-nomad/compare/v0.25.2...v0.25.3) (2026-05-26)


### Changed

* **config:** add skipAutoPermissionPrompt to KNOWN_SETTINGS_KEYS ([#142](https://github.com/funkadelic/claude-nomad/issues/142)) ([09b4d7c](https://github.com/funkadelic/claude-nomad/commit/09b4d7c27d74cc922f9c516296ca6123e1ee84f5))


### Documentation

* document runtime deps and foreground the security posture ([#145](https://github.com/funkadelic/claude-nomad/issues/145)) ([fb029ee](https://github.com/funkadelic/claude-nomad/commit/fb029eec1a6d915224a39cc2755ff76e42618365))
* refresh hero.svg tagline and doctor mockup ([#144](https://github.com/funkadelic/claude-nomad/issues/144)) ([58a0176](https://github.com/funkadelic/claude-nomad/commit/58a01760e8d977ce4cf46dcd3137c02f3bc6541c))

## [0.25.2](https://github.com/funkadelic/claude-nomad/compare/v0.25.1...v0.25.2) (2026-05-26)


### Fixed

* pre-existing robustness fixes from PR [#136](https://github.com/funkadelic/claude-nomad/issues/136) review ([#140](https://github.com/funkadelic/claude-nomad/issues/140)) ([bf4f443](https://github.com/funkadelic/claude-nomad/commit/bf4f443c50a47efafbb350d45d0e5d6883374f8d))

## [0.25.1](https://github.com/funkadelic/claude-nomad/compare/v0.25.0...v0.25.1) (2026-05-26)


### Fixed

* **doctor:** scan --check-shared like push to fix false negatives ([#134](https://github.com/funkadelic/claude-nomad/issues/134)) ([5063028](https://github.com/funkadelic/claude-nomad/commit/5063028c6a695709f7f2d2dfe3cceabedecc17f9))


### Changed

* split over-cap source and test files under the ~200-line cap ([#136](https://github.com/funkadelic/claude-nomad/issues/136)) ([0cc7eed](https://github.com/funkadelic/claude-nomad/commit/0cc7eed13abbc85084b04cfc8b686e53b26133c6))

## [0.25.0](https://github.com/funkadelic/claude-nomad/compare/v0.24.0...v0.25.0) (2026-05-25)


### Added

* **doctor:** add gitleaks version and mirror-Actions drift checks ([#125](https://github.com/funkadelic/claude-nomad/issues/125)) ([8a16e0c](https://github.com/funkadelic/claude-nomad/commit/8a16e0c274bb7b961c6fd2df9912874c572023ee))
* **extras:** support a single root file as an extras entry ([#132](https://github.com/funkadelic/claude-nomad/issues/132)) ([6303b62](https://github.com/funkadelic/claude-nomad/commit/6303b62de84406da6a7fa2b7eb7af28a0473d0aa))


### Fixed

* **drop-session:** cascade unstage into subagent transcript directory ([#120](https://github.com/funkadelic/claude-nomad/issues/120)) ([7f10d51](https://github.com/funkadelic/claude-nomad/commit/7f10d5135a7eaa9b6e74fb1aa863506a7b914a09))
* **push,update:** handle untracked extras in allow-list and fork merge ([#122](https://github.com/funkadelic/claude-nomad/issues/122)) ([e710a48](https://github.com/funkadelic/claude-nomad/commit/e710a48973a7c4e7479a9671d5891458a182dac7))
* **update:** skip push prompt when fork merge is a no-op ([#123](https://github.com/funkadelic/claude-nomad/issues/123)) ([77fdb20](https://github.com/funkadelic/claude-nomad/commit/77fdb20244a096e44a1fecd0a283e3401a78972d))


### Changed

* pin workflow actions to SHAs and drop persisted CI credentials ([#130](https://github.com/funkadelic/claude-nomad/issues/130)) ([b60109c](https://github.com/funkadelic/claude-nomad/commit/b60109c0cbb5dff1b13c4155cc12c3d98ce1b141))


### Documentation

* add CONTRIBUTING, PR template, and SECURITY policy ([#131](https://github.com/funkadelic/claude-nomad/issues/131)) ([774eb58](https://github.com/funkadelic/claude-nomad/commit/774eb58a36af032f7d1cd109d59f313c4ff6affa))
* lead README with a benefit-first pitch ([#133](https://github.com/funkadelic/claude-nomad/issues/133)) ([289e299](https://github.com/funkadelic/claude-nomad/commit/289e2994fd7dffb10818fe02aad64b193ad800b6))
* **readme:** foreground secret-safety in the intro ([#126](https://github.com/funkadelic/claude-nomad/issues/126)) ([e661e9f](https://github.com/funkadelic/claude-nomad/commit/e661e9f02247fc30630fd90d5facc65aa7b4f2a0))


### Dependencies

* bump SonarSource/sonarqube-scan-action from 8.0.0 to 8.1.0 ([#127](https://github.com/funkadelic/claude-nomad/issues/127)) ([603f20d](https://github.com/funkadelic/claude-nomad/commit/603f20d9a22528c8df19d328c91a02012690836c))
* bump the dev-dependencies group across 1 directory with 2 updates ([#128](https://github.com/funkadelic/claude-nomad/issues/128)) ([50b1b87](https://github.com/funkadelic/claude-nomad/commit/50b1b87b7288eed60280843504e6ccc2598f10b0))
* bump tsx from 4.22.2 to 4.22.3 in the prod-dependencies group ([#129](https://github.com/funkadelic/claude-nomad/issues/129)) ([a7ada00](https://github.com/funkadelic/claude-nomad/commit/a7ada000ec2d3dbee132c7b61dc207012e53c1c3))

## [0.24.0](https://github.com/funkadelic/claude-nomad/compare/v0.23.0...v0.24.0) (2026-05-24)


### Added

* **doctor:** add --check-shared preflight gitleaks scan ([#117](https://github.com/funkadelic/claude-nomad/issues/117)) ([0089d09](https://github.com/funkadelic/claude-nomad/commit/0089d09ef91ff7b6778b065bcfe8be97f4c54d1b))


### Documentation

* **readme:** document nomad doctor --check-shared preflight ([#119](https://github.com/funkadelic/claude-nomad/issues/119)) ([d08ed91](https://github.com/funkadelic/claude-nomad/commit/d08ed91bbfd4c976f56c510b086e375c4595e682))

## [0.23.0](https://github.com/funkadelic/claude-nomad/compare/v0.22.3...v0.23.0) (2026-05-23)


### Added

* **doctor:** warn when host node is below engines.node minimum ([#116](https://github.com/funkadelic/claude-nomad/issues/116)) ([3caf8d0](https://github.com/funkadelic/claude-nomad/commit/3caf8d09362b2f290af3d0efd9ea79a64aac39c1))


### Changed

* **tests:** add lockfile drift gate to catch release-please mismatches ([#114](https://github.com/funkadelic/claude-nomad/issues/114)) ([5847553](https://github.com/funkadelic/claude-nomad/commit/58475538ed405e1d2d1d00662ea6730ad124da42))

## [0.22.3](https://github.com/funkadelic/claude-nomad/compare/v0.22.2...v0.22.3) (2026-05-23)


### Changed

* **deps:** resync package-lock with manifest after 0.22.2 ([#109](https://github.com/funkadelic/claude-nomad/issues/109)) ([7317fd4](https://github.com/funkadelic/claude-nomad/commit/7317fd4bb375c5a5fb9c05c327fc75423946b0f0))

## [0.22.2](https://github.com/funkadelic/claude-nomad/compare/v0.22.1...v0.22.2) (2026-05-23)


### Fixed

* **gitleaks:** allowlist entropy-variant placeholders alongside the canonical PAT literal ([#107](https://github.com/funkadelic/claude-nomad/issues/107)) ([cb3bd59](https://github.com/funkadelic/claude-nomad/commit/cb3bd5923669aaf758d37afb5ed8f82261472d3a))

## [0.22.1](https://github.com/funkadelic/claude-nomad/compare/v0.22.0...v0.22.1) (2026-05-23)


### Fixed

* **gitignore:** anchor .planning/ to source repo root ([#105](https://github.com/funkadelic/claude-nomad/issues/105)) ([50c403d](https://github.com/funkadelic/claude-nomad/commit/50c403d7223f79f30fa28b99ce6e5b2dcc350356))

## [0.22.0](https://github.com/funkadelic/claude-nomad/compare/v0.21.0...v0.22.0) (2026-05-23)


### Added

* **extras-sync:** sync per-project .planning/ directories across hosts ([#103](https://github.com/funkadelic/claude-nomad/issues/103)) ([4563fe3](https://github.com/funkadelic/claude-nomad/commit/4563fe32a143dd9a2450baab8ec94a902800c2b3))

## [0.21.0](https://github.com/funkadelic/claude-nomad/compare/v0.20.0...v0.21.0) (2026-05-22)


### Added

* **config:** add settings.local.json to NEVER_SYNC ([#100](https://github.com/funkadelic/claude-nomad/issues/100)) ([26c7dc1](https://github.com/funkadelic/claude-nomad/commit/26c7dc1ef15206056349d117395cd22a4ee5bd84))


### Changed

* **utils:** drop unused writeJson helper ([#101](https://github.com/funkadelic/claude-nomad/issues/101)) ([168a9d7](https://github.com/funkadelic/claude-nomad/commit/168a9d7a582e3cd8ff97e26ac32c9ee4adad1a0d))

## [0.20.0](https://github.com/funkadelic/claude-nomad/compare/v0.19.0...v0.20.0) (2026-05-22)


### Added

* **update:** prompted auto-resolve for release-please artifact conflicts ([#98](https://github.com/funkadelic/claude-nomad/issues/98)) ([958cbf1](https://github.com/funkadelic/claude-nomad/commit/958cbf19839f1bda8ad0e25db0bb8495a88c2ee9))

## [0.19.0](https://github.com/funkadelic/claude-nomad/compare/v0.18.0...v0.19.0) (2026-05-22)


### Added

* **update:** auto-resolve sole package-lock.json merge conflict ([#96](https://github.com/funkadelic/claude-nomad/issues/96)) ([8d76be9](https://github.com/funkadelic/claude-nomad/commit/8d76be9791b427484d709d97a5d077539c0f9f1a))

## [0.18.0](https://github.com/funkadelic/claude-nomad/compare/v0.17.2...v0.18.0) (2026-05-22)


### Added

* **init:** auto-disable GitHub Actions on private mirror ([#94](https://github.com/funkadelic/claude-nomad/issues/94)) ([aee4736](https://github.com/funkadelic/claude-nomad/commit/aee47365f504c4700a619a2828c6fca8c18b1868))

## [0.17.2](https://github.com/funkadelic/claude-nomad/compare/v0.17.1...v0.17.2) (2026-05-22)


### Fixed

* **ci:** retry smoke-test install for registry propagation ([#92](https://github.com/funkadelic/claude-nomad/issues/92)) ([1ae7576](https://github.com/funkadelic/claude-nomad/commit/1ae75760f674e93be1fadc2b927ee4dd03f9d346))

## [0.17.1](https://github.com/funkadelic/claude-nomad/compare/v0.17.0...v0.17.1) (2026-05-21)


### Fixed

* **update:** explain y/N in push-merge prompt ([#90](https://github.com/funkadelic/claude-nomad/issues/90)) ([ab53960](https://github.com/funkadelic/claude-nomad/commit/ab5396041210f3770b34121c9875b38580ffc903))

## [0.17.0](https://github.com/funkadelic/claude-nomad/compare/v0.16.1...v0.17.0) (2026-05-21)


### Added

* ship to npm with bin shim and NOMAD_REPO override ([#88](https://github.com/funkadelic/claude-nomad/issues/88)) ([62b4ca3](https://github.com/funkadelic/claude-nomad/commit/62b4ca33a763efc39408f5f1fdbc50e2a1985e70))

## [0.16.1](https://github.com/funkadelic/claude-nomad/compare/v0.16.0...v0.16.1) (2026-05-21)


### Changed

* **output:** unify CLI output with doctor-style status glyphs ([#85](https://github.com/funkadelic/claude-nomad/issues/85)) ([98d6f6e](https://github.com/funkadelic/claude-nomad/commit/98d6f6edfc44bc9bc5f53e6ad8c1b3d04867d880))

## [0.16.0](https://github.com/funkadelic/claude-nomad/compare/v0.15.0...v0.16.0) (2026-05-21)


### Added

* **gitleaks:** recoverable UX for session JSONLs ([#83](https://github.com/funkadelic/claude-nomad/issues/83)) ([ef30db8](https://github.com/funkadelic/claude-nomad/commit/ef30db8ba4c599643769f3554b16e5cf6579c457))

## [0.15.0](https://github.com/funkadelic/claude-nomad/compare/v0.14.3...v0.15.0) (2026-05-21)


### Added

* **doctor:** version-first ordering and unified glyph gutter ([#80](https://github.com/funkadelic/claude-nomad/issues/80)) ([8b546a8](https://github.com/funkadelic/claude-nomad/commit/8b546a8a2812be5987628d6349b3757717c87d1b))


### Changed

* drop push: main triggers from codeql and lint workflows ([#82](https://github.com/funkadelic/claude-nomad/issues/82)) ([7386735](https://github.com/funkadelic/claude-nomad/commit/738673578758a63011ee7e4db332eafb9e348a4a))

## [0.14.3](https://github.com/funkadelic/claude-nomad/compare/v0.14.2...v0.14.3) (2026-05-20)


### Changed

* bump Node engine floor to 22.22.1 (lint-staged@17 requirement) ([#78](https://github.com/funkadelic/claude-nomad/issues/78)) ([2724afe](https://github.com/funkadelic/claude-nomad/commit/2724afe8f545fd02374114852f40e18139d6d2e6))

## [0.14.2](https://github.com/funkadelic/claude-nomad/compare/v0.14.1...v0.14.2) (2026-05-20)


### Testing

* close coverage gaps in utils, color, commands, push-checks, remap ([#76](https://github.com/funkadelic/claude-nomad/issues/76)) ([e392106](https://github.com/funkadelic/claude-nomad/commit/e3921069dea3148d5aabfa1553785731954c334e))

## [0.14.1](https://github.com/funkadelic/claude-nomad/compare/v0.14.0...v0.14.1) (2026-05-20)


### Testing

* **doctor:** isolate schema-failure exit-code from gitleaks state ([#74](https://github.com/funkadelic/claude-nomad/issues/74)) ([0148640](https://github.com/funkadelic/claude-nomad/commit/014864095b16440aa598072c6824059b4135fd75))

## [0.14.0](https://github.com/funkadelic/claude-nomad/compare/v0.13.0...v0.14.0) (2026-05-20)


### Added

* **resume:** resolve sessions started in subdirectories of mapped projects ([#73](https://github.com/funkadelic/claude-nomad/issues/73)) ([91ca332](https://github.com/funkadelic/claude-nomad/commit/91ca332e438829ea5a421f4eb9d9803c76557b2d))


### Fixed

* validate path-map schema before iteration ([#72](https://github.com/funkadelic/claude-nomad/issues/72)) ([9459fc3](https://github.com/funkadelic/claude-nomad/commit/9459fc370b68361a451f454883e3db28b0ebc7d2))


### Changed

* apply SonarQube minor cleanups ([#71](https://github.com/funkadelic/claude-nomad/issues/71)) ([aa36999](https://github.com/funkadelic/claude-nomad/commit/aa36999261d200881c043a331c78f60aeb30017c))
* **doctor:** tree-style output, drop [nomad] prefix ([#69](https://github.com/funkadelic/claude-nomad/issues/69)) ([329858e](https://github.com/funkadelic/claude-nomad/commit/329858e3510731b6e18c012755963d63f3f672b5))
* reduce cognitive complexity in doctor and resume ([#70](https://github.com/funkadelic/claude-nomad/issues/70)) ([e060fff](https://github.com/funkadelic/claude-nomad/commit/e060ffffcce247a0166fb2bdf71d5e15062aaece))


### Documentation

* **readme:** document nomad update and doctor version-check ([#67](https://github.com/funkadelic/claude-nomad/issues/67)) ([ce20fdd](https://github.com/funkadelic/claude-nomad/commit/ce20fdd8a14a45954f1d1c133a0a0d01c649fcc9))

## [0.13.0](https://github.com/funkadelic/claude-nomad/compare/v0.12.0...v0.13.0) (2026-05-20)


### Added

* **update:** add nomad update command for topology-aware upgrade ([#62](https://github.com/funkadelic/claude-nomad/issues/62)) ([689c10f](https://github.com/funkadelic/claude-nomad/commit/689c10f86496b8ea3bf25efed29d46d95c9f9dd1))


### Documentation

* **update:** add JSDoc to nomad update helpers ([#65](https://github.com/funkadelic/claude-nomad/issues/65)) ([e26fb7b](https://github.com/funkadelic/claude-nomad/commit/e26fb7b390790df2670b363a8e3dc7664322c7e9))

## [0.12.0](https://github.com/funkadelic/claude-nomad/compare/v0.11.2...v0.12.0) (2026-05-20)


### Added

* **doctor:** warn when local install is behind the latest release ([#60](https://github.com/funkadelic/claude-nomad/issues/60)) ([cd017f7](https://github.com/funkadelic/claude-nomad/commit/cd017f744cc65f114d2c68783d7bb9a5d23844df))

## [0.11.2](https://github.com/funkadelic/claude-nomad/compare/v0.11.1...v0.11.2) (2026-05-19)


### Changed

* **doctor:** extract per-check helpers to reduce cognitive complexity ([#58](https://github.com/funkadelic/claude-nomad/issues/58)) ([0876747](https://github.com/funkadelic/claude-nomad/commit/08767470d1c6c8406f528e962f8727fac9187f1d))

## [0.11.1](https://github.com/funkadelic/claude-nomad/compare/v0.11.0...v0.11.1) (2026-05-19)


### Changed

* **labeler:** exclude release-please PRs from dependencies label ([#56](https://github.com/funkadelic/claude-nomad/issues/56)) ([d4f1266](https://github.com/funkadelic/claude-nomad/commit/d4f126624589f119fa49f8769a7ba2f32e5a0368))


### Documentation

* **nomad:** expand default help output ([#54](https://github.com/funkadelic/claude-nomad/issues/54)) ([f535d8b](https://github.com/funkadelic/claude-nomad/commit/f535d8b69e44c589be5424bf40ccf2bfd09bf4c7))
* **readme:** add tests, release, coverage badges ([#57](https://github.com/funkadelic/claude-nomad/issues/57)) ([d87136b](https://github.com/funkadelic/claude-nomad/commit/d87136ba70a298731e1eaa1b475d2370cedf70a1))

## [0.11.0](https://github.com/funkadelic/claude-nomad/compare/v0.10.0...v0.11.0) (2026-05-19)


### Added

* **push:** add nomad push --dry-run flag ([#52](https://github.com/funkadelic/claude-nomad/issues/52)) ([560fa47](https://github.com/funkadelic/claude-nomad/commit/560fa4702e5bcf1f5c97314a9b7e66671c766a35))

## [0.10.0](https://github.com/funkadelic/claude-nomad/compare/v0.9.2...v0.10.0) (2026-05-19)


### Added

* **doctor:** mark every check-result line with an explicit PASS token ([#47](https://github.com/funkadelic/claude-nomad/issues/47)) ([f33c034](https://github.com/funkadelic/claude-nomad/commit/f33c034b3339831f0a9397022c35ba0c7b7166e0))
* **init:** add nomad init --snapshot mode ([#49](https://github.com/funkadelic/claude-nomad/issues/49)) ([35fd279](https://github.com/funkadelic/claude-nomad/commit/35fd2798d6b38e1945a16666196a316e02a07b4b))
* **init:** add nomad init verb, first-run FATAL, doctor repo state header ([#45](https://github.com/funkadelic/claude-nomad/issues/45)) ([f37cf95](https://github.com/funkadelic/claude-nomad/commit/f37cf95ebed2379a1c1550578f0428fdd773a99e))
* **pull,diff:** add nomad pull --dry-run and nomad diff verb ([#48](https://github.com/funkadelic/claude-nomad/issues/48)) ([bfcf457](https://github.com/funkadelic/claude-nomad/commit/bfcf457654a5b93f49c91b8531822e51e4eed7ce))
* **summary:** add end-of-run summary line for pull, push, diff ([#50](https://github.com/funkadelic/claude-nomad/issues/50)) ([90f294c](https://github.com/funkadelic/claude-nomad/commit/90f294ca7a7b7c93bcd054477a578b60942d4e67))


### Documentation

* **readme:** document nomad init, diff, dry-run, doctor PASS, summary line ([#51](https://github.com/funkadelic/claude-nomad/issues/51)) ([adeeb29](https://github.com/funkadelic/claude-nomad/commit/adeeb29493c8a085a80719df01d9423f817c682e))

## [0.9.2](https://github.com/funkadelic/claude-nomad/compare/v0.9.1...v0.9.2) (2026-05-19)


### Changed

* **commands:** split commands.ts into pull/push/doctor modules ([#42](https://github.com/funkadelic/claude-nomad/issues/42)) ([71e3259](https://github.com/funkadelic/claude-nomad/commit/71e3259a9f9777ffe813f16fda3fed3d4ec5c09b))


### Documentation

* **readme:** surface trade-offs section before Setup, add TOC ([#43](https://github.com/funkadelic/claude-nomad/issues/43)) ([9fdf79f](https://github.com/funkadelic/claude-nomad/commit/9fdf79ff19db37d6c23548e697c1d64b40605f11))

## [0.9.1](https://github.com/funkadelic/claude-nomad/compare/v0.9.0...v0.9.1) (2026-05-18)


### Changed

* **release-please:** authenticate via GitHub App so PRs trigger CI ([#40](https://github.com/funkadelic/claude-nomad/issues/40)) ([8ab97b9](https://github.com/funkadelic/claude-nomad/commit/8ab97b92c917b9a0d8dd65d809c6563121853c53))

## [0.9.0](https://github.com/funkadelic/claude-nomad/compare/v0.8.0...v0.9.0) (2026-05-18)


### Added

* **release-please:** route Dependabot updates to a Dependencies section ([#35](https://github.com/funkadelic/claude-nomad/issues/35)) ([a04c2e9](https://github.com/funkadelic/claude-nomad/commit/a04c2e926e7263a416452ca3824e7926eec44fcd))


### Changed

* add tests, lint, codeql, labeler, dependabot, pr-title, codecov workflows ([#28](https://github.com/funkadelic/claude-nomad/issues/28)) ([88a7f0b](https://github.com/funkadelic/claude-nomad/commit/88a7f0bf36c19ae817631da60e169b58db13e39f))
* **dependabot:** drop include:scope to avoid redundant deps(deps) titles ([#37](https://github.com/funkadelic/claude-nomad/issues/37)) ([d49d20f](https://github.com/funkadelic/claude-nomad/commit/d49d20f526b507aaa4962cc3ffc4d9794d62b48e))
* **dependabot:** pin @types/node major to track supported runtime ([#38](https://github.com/funkadelic/claude-nomad/issues/38)) ([026ab83](https://github.com/funkadelic/claude-nomad/commit/026ab833c97cb057984d8b536813efafc1672f55))
* **deps-dev:** bump lint-staged from 16.4.0 to 17.0.5 ([#34](https://github.com/funkadelic/claude-nomad/issues/34)) ([f08de47](https://github.com/funkadelic/claude-nomad/commit/f08de4737f0a28dd816ca812dda09aac0f25829e))
* **deps-dev:** bump the dev-dependencies group across 1 directory with 3 updates ([#31](https://github.com/funkadelic/claude-nomad/issues/31)) ([7edf58e](https://github.com/funkadelic/claude-nomad/commit/7edf58e5a7e9e6cece45bc3b5335383d3b582302))
* **deps-dev:** bump typescript from 5.9.3 to 6.0.3 ([#32](https://github.com/funkadelic/claude-nomad/issues/32)) ([97166f3](https://github.com/funkadelic/claude-nomad/commit/97166f30b364e7870b0d68358baa31de60bc1dcb))
* **deps:** bump github/codeql-action from 3 to 4 ([#30](https://github.com/funkadelic/claude-nomad/issues/30)) ([f9142e4](https://github.com/funkadelic/claude-nomad/commit/f9142e46dc49e2619139c306dac87ccd410c169d))
* skip workflows on private repos so user mirrors stay quiet ([#39](https://github.com/funkadelic/claude-nomad/issues/39)) ([635e46c](https://github.com/funkadelic/claude-nomad/commit/635e46c673c46146e3d052d009d166dc931b1c12))


### Dependencies

* **deps:** bump codecov/codecov-action from 6.0.0 to 6.0.1 ([#36](https://github.com/funkadelic/claude-nomad/issues/36)) ([bee25d9](https://github.com/funkadelic/claude-nomad/commit/bee25d9191de2dfc1c0460ec5a2e81bba46a405d))

## [0.8.0](https://github.com/funkadelic/claude-nomad/compare/v0.7.1...v0.8.0) (2026-05-18)


### Added

* **push-checks:** mirror install.sh gitleaks scaffold in runtime hint ([#26](https://github.com/funkadelic/claude-nomad/issues/26)) ([642d023](https://github.com/funkadelic/claude-nomad/commit/642d0235a1166b459f9ef973dd24016f8704d769))

## [0.7.1](https://github.com/funkadelic/claude-nomad/compare/v0.7.0...v0.7.1) (2026-05-18)


### Fixed

* **update:** absorb origin/main before merging upstream ([#24](https://github.com/funkadelic/claude-nomad/issues/24)) ([4d91679](https://github.com/funkadelic/claude-nomad/commit/4d916793e8a8036defc465dc271f42ed34ddb540))

## [0.7.0](https://github.com/funkadelic/claude-nomad/compare/v0.6.0...v0.7.0) (2026-05-18)


### Added

* **install:** add explicit gitleaks install commands and PATH detection ([#22](https://github.com/funkadelic/claude-nomad/issues/22)) ([1aaafff](https://github.com/funkadelic/claude-nomad/commit/1aaafffaf5b433feefb36eaaba84eeda75a56c53))

## [0.6.0](https://github.com/funkadelic/claude-nomad/compare/v0.5.1...v0.6.0) (2026-05-18)


### Added

* add `npm run update` for one-command CLI updates ([#20](https://github.com/funkadelic/claude-nomad/issues/20)) ([3ff7191](https://github.com/funkadelic/claude-nomad/commit/3ff7191c70af55c174a51313074358733bf10983))

## [0.5.1](https://github.com/funkadelic/claude-nomad/compare/v0.5.0...v0.5.1) (2026-05-18)


### Changed

* **install:** advise on gitleaks presence during setup ([#17](https://github.com/funkadelic/claude-nomad/issues/17)) ([4747440](https://github.com/funkadelic/claude-nomad/commit/4747440a610e53d311bf00e7106d4e1b1dc065fa))
* track src/nomad.ts as executable, drop chmod from install.sh ([#19](https://github.com/funkadelic/claude-nomad/issues/19)) ([a859893](https://github.com/funkadelic/claude-nomad/commit/a85989321336b5aaa55d1765906404ed95deccd8))

## [0.5.0](https://github.com/funkadelic/claude-nomad/compare/v0.4.0...v0.5.0) (2026-05-18)


### Added

* **push:** safe push pipeline + doctor push-readiness diagnostics ([#15](https://github.com/funkadelic/claude-nomad/issues/15)) ([c0b2c4a](https://github.com/funkadelic/claude-nomad/commit/c0b2c4a852a087eabe81297337b76e01647a460f))

## [0.4.0](https://github.com/funkadelic/claude-nomad/compare/v0.3.2...v0.4.0) (2026-05-17)


### Added

* add backup, lockfile, atomic write, and push allow-list to nomad ([#14](https://github.com/funkadelic/claude-nomad/issues/14)) ([95249e0](https://github.com/funkadelic/claude-nomad/commit/95249e0a658b96d2ce94989d91763f64c7cc8bc3))


### Fixed

* **links:** expect my-statusline.cjs since parent package is ESM ([#12](https://github.com/funkadelic/claude-nomad/issues/12)) ([a59d4d1](https://github.com/funkadelic/claude-nomad/commit/a59d4d1e23904cef9c6c65868f8f3e3ee9f86c1c))

## [0.3.2](https://github.com/funkadelic/claude-nomad/compare/v0.3.1...v0.3.2) (2026-05-16)


### Documentation

* **readme:** document NOMAD_HOST, TBD placeholder, migration flow, and cross-OS gotchas ([#10](https://github.com/funkadelic/claude-nomad/issues/10)) ([d95c4b1](https://github.com/funkadelic/claude-nomad/commit/d95c4b1c2665081d14c083723520f9bde8056b4c))

## [0.3.1](https://github.com/funkadelic/claude-nomad/compare/v0.3.0...v0.3.1) (2026-05-16)


### Fixed

* harden nomad push pipeline against drift and lint failures ([#8](https://github.com/funkadelic/claude-nomad/issues/8)) ([541399f](https://github.com/funkadelic/claude-nomad/commit/541399fc1e07540132ab50c778729dead054eed1))

## [0.3.0](https://github.com/funkadelic/claude-nomad/compare/v0.2.1...v0.3.0) (2026-05-15)


### Added

* NOMAD_HOST env override and recursive cpSync session sync ([#7](https://github.com/funkadelic/claude-nomad/issues/7)) ([1ab7a33](https://github.com/funkadelic/claude-nomad/commit/1ab7a332a5ff51b7ce73bca0785bb9d854dffb28))


### Changed

* **test:** wire up v8 coverage via npm run coverage ([#5](https://github.com/funkadelic/claude-nomad/issues/5)) ([a2be611](https://github.com/funkadelic/claude-nomad/commit/a2be611fbc7990e56ff14bd57ed5237db7c01c29))

## [0.2.1](https://github.com/funkadelic/claude-nomad/compare/v0.2.0...v0.2.1) (2026-05-15)


### Fixed

* **install:** mark install.sh executable ([#4](https://github.com/funkadelic/claude-nomad/issues/4)) ([4f38a0e](https://github.com/funkadelic/claude-nomad/commit/4f38a0e810e7d27fb6bc1b9df5899fe771a85754))


### Documentation

* clarify two-repo model and bootstrap flow in README ([#2](https://github.com/funkadelic/claude-nomad/issues/2)) ([944619f](https://github.com/funkadelic/claude-nomad/commit/944619f72c052fb53293ba2af59768667e9f332d))

## [0.2.0](https://github.com/funkadelic/claude-nomad/compare/v0.1.0...v0.2.0) (2026-05-14)


### Added

* initial CLI for syncing ~/.claude across hosts ([437fd5c](https://github.com/funkadelic/claude-nomad/commit/437fd5c4b3405cf3154c155b6bc15e8012c5ea38))


### Changed

* add husky hooks and commitlint config ([c5f1854](https://github.com/funkadelic/claude-nomad/commit/c5f1854d64ff6dd3c1aeb012d824cd6de3147c4c))
* add MIT license ([82f1a4d](https://github.com/funkadelic/claude-nomad/commit/82f1a4d7385bd2504818ed847e0a6ac51790fab9))
* add prettier and eslint configs ([d8f0dbc](https://github.com/funkadelic/claude-nomad/commit/d8f0dbc41b0fbec1a488479ced75b61fff7d27c7))
* **ci:** add release-please workflow ([8e58a71](https://github.com/funkadelic/claude-nomad/commit/8e58a71817744b0d98214deb8bb31f54d89e3843))
* **ci:** update release-please config ([911fed1](https://github.com/funkadelic/claude-nomad/commit/911fed12857a30305797d6f1e581b34e7f977f71))
