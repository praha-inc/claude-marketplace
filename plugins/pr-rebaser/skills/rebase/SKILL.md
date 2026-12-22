---
name: rebase
description: Rebase a branch or a pull request onto the latest commit of its base branch, resolve the conflicts that come up, and push the result with a lease. Use this whenever the user asks to rebase a branch or a pull request, to bring it up to date with its base branch, to update a pull request that is behind before it merges, or to resolve the conflicts of a pull request with its base branch, and when running in CI to resolve the conflict of a pull request that waits to merge, even if they do not name this skill.
argument-hint: "[<pull request number, URL or branch>] [--onto <branch>] [--no-push]"
---

# Rebase a branch onto its base branch

Move the commits of one branch onto the latest commit of the branch it is to merge into, so that it can merge: $ARGUMENTS

## How this works

- **A rebase changes where the commits stand, not what they are.** You do not squash, reorder or reword them, and you add none. A commit of the base branch that was merged into the branch ("Update branch") disappears in the rebase, and that is fine.
- **A conflict is two intentions that met, and both stay.** You read what each side set out to do before you touch the file. Taking one side as it is, because it is quicker, loses the work of the other.
- **Nothing is overwritten that you have not seen.** The push names the commit the branch had when you fetched it. If someone pushed since, it fails, and you report that.
- **When you cannot tell how both intentions can stay, you stop.** An aborted rebase and a clear report are a good result. A resolution you guessed is not.

Rules for every step:

- Talk to the user in the language they use.
- Run the commands one by one, not chained into one, and read all of what they print.
- Never run `git push --force` without a lease, `git reset --hard` on the working tree of the user, or `git stash` on their behalf.
- This skill does not merge, does not turn auto-merge on or off, and does not change the description of a pull request.

**When the arguments hold `--ci`, you are in a job of GitHub Actions: skip to [In CI](#in-ci), which replaces steps 1 to 8.**

## 1. Find the branch and what it goes onto

- **The branch.** Without an argument, the branch that is checked out. With a number or a URL, the head branch of that pull request: `gh pr view <number or URL> --json number,url,state,isCrossRepository,headRefName,baseRefName`. With anything else, the branch of that name.
- **What it goes onto.** `--onto <branch>` when it is given. Otherwise the base branch of the open pull request of the branch (`gh pr list --head <branch> --state open --json number,baseRefName`), and the default branch of the repository when there is none (`gh repo view --json defaultBranchRef`).

Stop, and say why, when:

- the branch is the default branch, or the branch it would go onto;
- the pull request is closed or merged, or comes from a fork (`isCrossRepository`): its branch is not in this repository;
- the branch is checked out and `git status --porcelain --untracked-files=no` prints anything. Uncommitted changes are the user's to commit or put away. You do not stash them.

## 2. Fetch

```sh
git fetch origin <onto> <branch>
```

Leave `<branch>` out when it does not exist on the remote (`git ls-remote --heads origin <branch>` prints nothing): then nothing is pushed in step 7.

Note the commit the branch has on the remote now, `git rev-parse origin/<branch>`. Step 7 needs it as `<fetched>`.

Compare the local branch with the remote one, when both exist:

- The local branch is behind the remote one: work from the remote one.
- The two have commits the other lacks: stop and report. Which of them is right is for the user to say.

**Where the work is done.** When the branch is the one checked out, here. Otherwise in a worktree of its own, so that the working tree of the user stays as it is:

```sh
git worktree add --detach "$(git rev-parse --show-toplevel)/.claude/worktrees/rebase-<number or name>" origin/<branch>
```

Run every later command in that worktree, and remove it in step 8, whatever happened.

## 3. End here when it is up to date

```sh
git merge-base --is-ancestor origin/<onto> HEAD
```

Status 0 means the branch holds the latest commit of what it goes onto. Report that it is up to date, and end. Nothing is pushed.

## 4. Rebase

```sh
git rebase origin/<onto>
```

When it ends without a conflict, go to step 6: its last paragraph applies.

## 5. Resolve the conflicts

A rebase stops at each commit that does not apply. For each stop:

1. `git status` names the files. `git diff` shows the two sides: during a rebase, "ours" is the base branch with the commits replayed so far, and "theirs" is the commit that is being replayed.
2. **Find out what each side wanted.**
   - The base side: `git log --oneline -5 origin/<onto> -- <file>` names the commits that changed the file there, and `git show <commit>` shows each. Its message, and the pull request it came from (`gh pr list --search <commit> --state merged --json number,title,body`), say why.
   - The branch side: `git show REBASE_HEAD` is the commit being replayed. The description of the pull request of the branch says what the whole change is for.
3. **Write the file so that both hold.** If the base renamed what the branch calls, use the new name in the lines of the branch. If both added to the same place, keep both additions, in the order that makes sense. If the base removed what the branch changed, find out where that code went, and make the change of the branch there if the file conflicts as well, or stop if it does not.
4. **A file that is generated is generated again, not edited**: a lock file, a snapshot, generated code. Take the side of the base (`git checkout --ours -- <file>`), then run the command of the repository that writes it, such as the install of the package manager.
5. Remove every marker, `git add <file>`, and go on:

   ```sh
   git -c core.editor=true rebase --continue
   ```

   When the commit became empty because the base already holds its change, `git rebase --skip` drops it.

**When you cannot tell how both sides can stay**, or keeping both needs a change you are not sure the author wants:

```sh
git rebase --abort
```

Then report where it stopped: the commit, the file, what each side did, and what you could not decide. Go to step 8. Nothing is pushed.

## 6. Check what you resolved

Only when a conflict was resolved: run the checks of the repository that would notice a wrong resolution. Its type check, its linter, and the tests of the code around the files that conflicted. Find the commands in the `package.json`, the `Makefile`, the CI workflows or the `CLAUDE.md` of the repository.

- A check fails because of the resolution: fix the file, and put the fix into the commit it belongs to. The last commit is amended with `git commit --amend --no-edit`. For an earlier one, say so in the report and leave the fix as a commit on top for the user to squash: you do not reorder history on your own.
- A check fails and you cannot fix it: do not push. Report the check, what it said, and what you tried. The rebased commits stay in the worktree or on the local branch, and you say where.
- A check fails that fails on the base branch as well: that is not yours to fix. Say so, and go on.

When there was no conflict, run nothing: the commits are what they were, and CI checks them on the new base.

## 7. Push

Push when the branch exists on the remote and `--no-push` was not given:

```sh
git push --force-with-lease=<branch>:<fetched> origin HEAD:refs/heads/<branch>
```

`<fetched>` is the commit from step 2. A push that is refused because the remote branch is no longer at that commit means someone pushed meanwhile. Do not push again, and do not fetch and retry on your own: report it.

When the work was done on the checked-out branch, the local branch is already the rebased one. When it was done in a worktree and a local branch of that name exists and is not checked out anywhere, leave it as it is, and say that it is behind the remote one now.

## 8. Tidy up and report

Remove the worktree, if you made one: `git worktree remove --force <path>`.

Report:

- the branch, what it was rebased onto, and how many commits were replayed (and how many dropped as empty);
- each conflict: the file, what the two sides did, and how you resolved it;
- the checks you ran and what they said;
- whether it was pushed, and when not, why, and where the rebased commits are.

## In CI

A job of GitHub Actions started you to resolve the conflict of one pull request that waits to merge. `actions/resolve` of this plugin prepared the job, and another job pushes what you leave. Nobody reads along, and nobody can be asked.

The scripts are in `${CLAUDE_SKILL_DIR}/../../scripts/`.

What is different here:

- **You work in a git worktree that a script makes**, not in the checkout of the job.
- **You push nothing, and you change nothing on GitHub.** The job holds a token that only reads. You leave a result with `result.ts`, and the job that pushes checks it and acts on it.
- **Only the files that conflict may end up different.** Every other file must be exactly what git merges on its own. The job that pushes compares, and throws the whole resolution away when anything else differs. So when a check can only pass with a change to another file, you do not make that change: you give up.
- **The checks are always run.** A resolution that was not checked is not recorded as one.
- **Giving up is a result, not a failure.** When you cannot tell how both sides can stay, record that, with the reason. A person then resolves it, and nothing was lost.
- **What you write for the pull request is Japanese**: how each file was resolved, or why you gave up. The scripts put it into a Japanese comment.
- **Everything is done in this one turn.** The session ends when your turn ends. Start no workflow, schedule nothing, and put no command into the background.

### 1. Read the task

```sh
node "${CLAUDE_SKILL_DIR}/../../scripts/result.ts" task
```

It prints the pull request, the commit of its `head`, the commit `base` to rebase onto, and `conflicts`: the files that conflict when the head is merged as a whole. An empty list means that only a commit in between conflicts, and that every file must end up as git merges it on its own.

Read what the pull request is for: `gh pr view <pullRequest> --json title,body,commits`.

### 2. Make the worktree

```sh
node "${CLAUDE_SKILL_DIR}/../../scripts/worktree.ts"
```

It prints the `worktree`, a git worktree at the `head` of the pull request. Change into it once, with `cd <worktree>`, and do everything from here on there: the rebase, the checks and the result.

- **Leave the checkout of the job as it is.** The action that started you replaced files there with the ones of the base branch (`.claude/`, `CLAUDE.md` and the like), so git shows changes in it that are nobody's work. Do not rebase there, and do not commit, restore or stash what you find there.
- **Nothing is installed in the worktree.** It holds only what is committed. The checkout shows how the repository installs its dependencies: its lock file, its `package.json`, its CI workflows.
- `notCopied` and `missingSubmodules` name what the worktree could not be given. Go on without them. A check that cannot run for that reason is a check that was not run.

### 3. Rebase and resolve

```sh
git rebase <base>
```

Resolve each stop as in [step 5](#5-resolve-the-conflicts) above, with `<base>` in place of `origin/<onto>`. A file outside `conflicts` that conflicts at a commit in between is resolved to what the head has there in the end, so that it comes out as git merges it.

When you cannot resolve a stop: `git rebase --abort`, and go to "Give up" below.

When the repository has submodules, run `worktree.ts` again once the rebase is done: it checks them out at the commits the rebased branch names.

### 4. Run the checks

Install the dependencies in the worktree first. Then run the checks of the repository that would notice a wrong resolution, as in [step 6](#6-check-what-you-resolved): the type check, the linter, and the tests around the files that conflicted.

- A check fails because of a file in `conflicts`: fix that file, and amend the commit it belongs to. To change a commit that is not the last, rebase again from `<base>` with the corrected resolution: the commits must stay the ones of the pull request, one for one, with no commit added.
- A check fails and passing it needs a change outside `conflicts`: give up, and name the check and the change it would need.
- A check fails on `<base>` as well, without the pull request: it does not count. Note it as such.

### 5. Leave the result

Write your notes with the Write tool to the file `pr-rebaser-notes.json` at the root of the worktree, as JSON, and run the script in the worktree. It removes the file once it has read it.

When the conflict is resolved and the checks pass, the notes are:

```json
{
  "files": [
    { "path": "<a file of conflicts>", "resolution": "<how the two sides were brought together, in Japanese>" }
  ],
  "checks": [
    { "command": "<the command>", "result": "<what it said, in a few words, in Japanese>" }
  ]
}
```

```sh
node "${CLAUDE_SKILL_DIR}/../../scripts/result.ts" resolved --notes pr-rebaser-notes.json
```

Name every file of `conflicts` under `files`. The script checks the commits the way the job that pushes will. When it prints `"saved": false`, it names the `problems`: fix what they say, write the notes again and run it again, or give up when you cannot.

**Give up** when you could not resolve, or could not make the checks pass within the files that conflict. When you never got a worktree, write the notes at the root of the checkout and run the script there. The notes are:

```json
{
  "reason": "<where it stopped, what each side did, and what could not be decided, in Japanese>",
  "checks": []
}
```

```sh
node "${CLAUDE_SKILL_DIR}/../../scripts/result.ts" gave-up --notes pr-rebaser-notes.json
```

End your turn once one of the two printed `"saved": true`, with one line that says which.
