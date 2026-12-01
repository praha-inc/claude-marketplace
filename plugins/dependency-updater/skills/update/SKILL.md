---
name: update
description: Update the dependencies of a repository in the groups its Renovate configuration defines, and open one pull request for each group. Runs Renovate locally to find what can be updated and how the configuration groups it, applies the updates of each group on a branch, checks with Renovate that they were applied, and opens the pull request with the title, labels and auto-merge setting the configuration gives it. An existing pull request of a group is rebuilt when its updates changed, and a dependency that was moved to a pull request of its own stays out of its group. Use this whenever the user asks to update dependencies in bulk, to open or refresh the grouped dependency update pull requests, or when running as the scheduled dependency update in CI, even if they do not name this skill.
argument-hint: "[--output <directory>] [--base <branch>] [--session <directory>]"
---

# Update dependencies in groups

Bring the dependency update pull requests of this repository up to date: one pull request for each group of updates that the repository's Renovate configuration defines.

The arguments, if any were given with the command: $ARGUMENTS

Talk to the user in the language they use. Write what goes into a pull request in the language the repository's recent pull requests are written in.

Renovate decides what is updated and how it is grouped, and scripts do the reading and writing on GitHub, so that those parts come out the same every time. Your part is the one in between: changing the files so that each update is applied. The files under `.github/` are the exception: a script changes those, with the code Renovate itself applies an update with, because a workflow decides what runs with the secrets of the repository.

The scripts are in `${CLAUDE_SKILL_DIR}/../../scripts/`. They need Node.js 24 or later, because they run Renovate with `npx`, and the GitHub CLI.

## 1. Plan

```sh
node "${CLAUDE_SKILL_DIR}/../../scripts/plan.ts" [--output <directory>] [--base <branch>]
```

Pass `--output` and `--base` on when they were given with the command, and do not add them otherwise.

When `--session <directory>` was given with the command, the session was started before you ran, by a step of a workflow. Run the script with `--session <directory>` and nothing else: it plans nothing, and prints the plan that was made.

The script runs Renovate on the base branch as it is on the remote, reads the pull requests this plugin has open, and prints JSON with:

- `sessionDirectory`: the directory of this session, which every later command takes. It is `null` when there is nothing to do and nothing to hand on.
- `publish`: `skill` when you publish the result in step 3, `caller` when something else does. It is `caller` exactly when `--output` was given.
- `actions`: what has to be done. An action of type `open` creates a pull request, or rebuilds the branch of the one in `pullRequest`, and is the only type you prepare. It has an `id`, the `branch`, the `title`, its `updates` and a `kind`. Most are of kind `group`. One of kind `isolated` rebuilds a pull request that holds a single dependency and conflicts with the base branch: you prepare it the same way, and step 2 says what differs. The other types (`close`, `rebase`) need nothing from you.
- `left`: groups that need something and are left alone, with the reason, such as a branch someone else pushed to.
- `excluded`: updates kept out of their group because they are in an isolated pull request.
- `ignored`, `skipped` and `problems`: what Renovate would do that this plugin does not, the dependencies Renovate did not look up, and the warnings it logged. `problems` also names each open pull request that carries the marker of this plugin and was opened by another account than the one that publishes: it is not taken for one of this plugin, and its branch is left alone.

If the script fails, stop and report the error. Do not work out the updates yourself: a pull request this skill opens can merge on its own, so what goes into it has to be what Renovate found.

If `actions` is empty, there is nothing to do. Say so, mention what is in `left` and `problems`, and stop.

## 2. Prepare each action

For every action of type `open`, one after another:

### Begin

```sh
node "${CLAUDE_SKILL_DIR}/../../scripts/work.ts" begin <sessionDirectory> <id>
```

It creates a git worktree at the base branch and prints its path as `worktree`, with the `updates` again. Make every change of this action inside that worktree, and nowhere else. The working tree of the user is not touched by this skill.

It also puts in place what the updates change in the files under `.github/`, and prints those files as `appliedByScript`. They are done: do not edit a file under `.github/` yourself, in any way. A lock file there is still the package manager's to update, as below.

`end` and `abandon` remove the worktree. A shell that is still inside it then has no directory, and its next command does not run: when a command has to run in the worktree, such as the package manager, go back to where you started before either of the two.

### Apply the updates

Each update names its `manager`, the `packageFile` the dependency is declared in, the `depName`, and where it goes: from `currentValue` to `newValue`, and from `currentDigest` to `newDigest` when it is pinned by a digest.

The updates whose `packageFile` is under `.github/` are applied already. Apply the others. Change the files with the tool that edits a file, one declaration at a time, and not with a shell command such as `sed`: where this skill runs in CI, the shell is there for the scripts and the package manager. Run the commands of this skill one by one as well, not chained into one, so that a refusal stops one step and not the action. An action whose updates are all under `.github/` needs no change from you: go on to verify it.

- **Change the declaration.** Open `packageFile`, find where `depName` is declared, and replace the old value with the new one. Keep everything else on the line as it is, such as a range prefix that `newValue` already carries, or quotes.
- **Change the digest with it.** For a dependency pinned by a digest, such as `uses: actions/checkout@<commit> # v6.0.1` or `FROM node:24-alpine@sha256:…`, replace the digest with `newDigest` and the version next to it with `newValue`. An update of type `pinDigest` adds the digest where there was none: `uses: actions/checkout@v6` becomes `uses: actions/checkout@<newDigest> # v6`. Other updates can carry a `newDigest` too, such as the checksum of an npm package. That one is written nowhere by hand: it ends up in the lock file.
- **A dependency can be declared more than once.** Each update names one file. Within that file, update every place that declares the dependency at `currentValue`.
- **Update the lock file with the package manager**, in the mode that resolves versions without installing packages or running their scripts. Use the version of the package manager the repository pins. Run it once, after all the declarations of the action are changed.

  | Package manager | Command |
  |-----------------|---------|
  | pnpm | `pnpm install --lockfile-only` |
  | npm | `npm install --package-lock-only --ignore-scripts` |
  | Yarn 2 or later | `yarn install --mode=update-lockfile` |
  | Bun | `bun install --lockfile-only` |
  | Cargo | `cargo update --package <crate> --precise <version>` |
  | Go | `go get <module>@<version>`, then `go mod tidy` |
  | Bundler | `bundle lock --update <gem>` |
  | Poetry | `poetry lock` |
  | uv | `uv lock` |
  | Composer | `composer update <package> --no-install --no-scripts` |

  Where the shell may only run the commands a workflow allows, a command that changes into the worktree first can be refused. Name the worktree with the option of the package manager instead, after the words of the command above, such as `pnpm install --lockfile-only --dir <worktree>`.

  An update whose `newValue` equals its `currentValue` and that is not one of a digest only moves the locked version, to `newVersion`: the lock file is the only file it changes. The commands above keep a locked version that still fits its range, so name the dependency and the version instead, with the option that leaves the declared range as it is. With pnpm that is `pnpm update --no-save --lockfile-only <name>@<newVersion>`. `verify` prints the files that changed: for such an update, only the lock file may be among them.

Change nothing else. Do not install the dependencies, do not run the code or the tests, and do not fix what an update breaks: whether an update works is decided by the checks of the pull request, and a dependency that fails them is dealt with by the `fix` skill. A pull request of this skill can merge on its own, and it is only allowed to when it holds nothing but its updates.

### Verify

```sh
node "${CLAUDE_SKILL_DIR}/../../scripts/work.ts" verify <sessionDirectory> <id>
```

It runs Renovate in the worktree. An update that was applied is no longer reported, so every update of the action must be gone. When it prints `"verified": false`, read `problems`, correct the files, and run it again. It names the update that is still reported, which usually means the declaration was changed in the wrong place or to the wrong value. When the update it names is one of a file under `.github/`, the script could not apply it: abandon the action with that as the reason, and do not apply it by hand.

For an action of kind `isolated`, the script then puts back the changes the pull request held besides its update, and prints `"carriedFix": true`. Those changes are someone's fix, checked when it was made: leave them exactly as they are, and do not run or change anything because of them. When it prints `"carriedFix": false`, they no longer apply to the base branch. Abandon the action with that as the reason. The pull request then stays as it is, for a person to bring up to date.

`updatesRenovateDidNotReportBefore`, when it is there, lists updates that Renovate reports now and did not before. Renovate words an update differently once the file moved on, so this is often harmless, but check that you did not change a dependency you were not asked to.

### End

```sh
node "${CLAUDE_SKILL_DIR}/../../scripts/work.ts" end <sessionDirectory> <id>
```

It saves the changes as a patch and removes the worktree. For a group it refuses when files were changed after `verify`: undo them. For an action of kind `isolated`, the changes `verify` put back are saved as a second patch, under the subject they had.

When an action cannot be prepared, because an update cannot be applied, an edit it needs is refused, or it does not verify after you corrected it, give the action up and say why, then go on with the next one. Do not leave part of a group out to make the rest pass, and do not look for another way to make an edit that was refused: the reason goes into the report, for a person to decide.

```sh
node "${CLAUDE_SKILL_DIR}/../../scripts/work.ts" abandon <sessionDirectory> <id> <reason>
```

Every action ends prepared or abandoned before you stop. When `publish` is `caller`, nobody is there to answer a question, and an action left open fails the job that publishes the session: abandon it with what you would have asked as the reason.

## 3. Publish

When `publish` is `caller`, stop here: something else publishes the session, such as a later job in CI. Say which actions are prepared and which were abandoned, and name the directory.

When `publish` is `skill`, publish the session. Running this skill opens and updates pull requests without asking again.

```sh
node "${CLAUDE_SKILL_DIR}/../../scripts/publish.ts" <sessionDirectory> [--base <branch>]
```

Pass `--base` on when it was given with the command: the script publishes to the default branch otherwise, and refuses a session for another one. It builds a commit from each patch, pushes the branches, creates or updates the pull requests with the title and labels Renovate gave them, and turns on auto-merge for the groups whose configuration allows it. It prints an outcome for each action, with `warnings`.

## 4. Report

Say what was done: the pull requests that were created, rebuilt or closed, with their URLs, and for a rebuilt one of kind `isolated` that its reviewer has to look at it again; the actions that were skipped, abandoned or failed, with the reason; and what was in `left`. Pass on the warnings as they are, such as a pull request that will not merge on its own because its commit holds more than its updates.
