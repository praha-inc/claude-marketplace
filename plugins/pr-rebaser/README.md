# pr-rebaser

Keeps the pull requests that wait to merge on top of their base branch.

Where a branch must be up to date before it merges, every merge leaves the other pull requests behind again. Someone then rebases the next one, waits for its checks and its merge, and rebases the one after. This plugin does that waiting and rebasing:

- **A skill**, `/pr-rebaser:rebase`, rebases a branch or a pull request onto its base branch, resolves the conflicts, and pushes with a lease.
- **Actions for GitHub Actions** rebase the pull request that has had auto-merge on the longest, each time another one merges. A pull request that conflicts with its base branch does not hold the others up: it is skipped, and Claude resolves its conflict in a job of its own.

The plugin merges nothing and never turns auto-merge on. Merging stays with the auto-merge of GitHub.

## Requirements

- A base branch whose protection requires branches to be up to date before merging, with required checks, and auto-merge allowed in the repository. Without that rule a pull request merges without a rebase, and this plugin has nothing to do.
- **A private repository whose writers you trust, and no pull requests from forks.** Whoever can turn auto-merge on, or put a label on a pull request, has this plugin rewrite that branch. Pull requests from forks are never touched.
- For the skill: `git` and the [GitHub CLI](https://cli.github.com/) (`gh`), signed in.
- For the actions: Node.js 24 or later in the job, which a runner of GitHub holds, and a GitHub App of your own.

If GitHub's [merge queue](https://docs.github.com/en/repositories/configuring-branches-and-other-settings-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) is available to you, look at it first. It solves the same problem on GitHub's side and checks several pull requests together, where this plugin moves them on one by one.

## The skill

```
/pr-rebaser:rebase [<pull request number, URL or branch>] [--onto <branch>] [--no-push]
```

- Without an argument, the branch that is checked out is rebased. With one, the branch of that pull request, or the branch of that name, in a git worktree of its own, so that your working tree stays as it is.
- It goes onto `--onto` when you give it, otherwise onto the base branch of its open pull request, otherwise onto the default branch.
- A conflict is resolved by reading what both sides set out to do, so that both stay. A file that is generated, such as a lock file, is generated again. When Claude cannot tell how both sides can stay, it aborts the rebase and reports where it stopped.
- After a conflict was resolved, the checks of the repository are run. Without a conflict nothing is run: CI checks the commits on their new base.
- The push is `git push --force-with-lease`, naming the commit the branch had when it was fetched. If someone pushed in between, it fails and nothing is overwritten. `--no-push` leaves the push out.
- Uncommitted changes are never stashed for you, commits are never squashed, reordered or reworded, and a branch of a fork is refused.

## In GitHub Actions

One workflow runs when a pull request merges, when auto-merge is turned on for one, when the `rebase` label is put on one, and when the checks of one fail. Each run reads the state from GitHub anew, so it does not matter which of these started it.

### Which pull request is rebased

The pull requests that **go into the default branch, are open, are no drafts, come from this repository and have auto-merge on** wait in the order auto-merge was turned on for them. A run looks at them from the oldest:

| The pull request | What the run does |
|------------------|-------------------|
| waits for a review, or changes were requested | skips it |
| has a required check that failed | skips it |
| is up to date with the default branch | **stops**: this one merges when its checks pass, and the ones behind it are left alone |
| is behind and conflicts with the default branch | skips it, and hands it to the jobs that resolve |
| is behind and does not conflict | **rebases it, and stops** |

So one pull request is rebased in a run at most, and none while another one is on its way. Rebasing all of them at once would be wasted: one merges, and the rest are behind again.

- The rebase is done by GitHub, on its side, as the "Update with rebase" button does it. The action checks nothing out and runs no code of the repository.
- Turning auto-merge off and on again puts a pull request at the end.
- Where the default branch requires no check at all, every check counts.
- A pull request that goes into another branch does not wait in line. Use the label for it.

### The `rebase` label

Put the label `rebase` on a pull request to have that one rebased now, whatever waits: without auto-merge, as a draft, with failed checks, into any base branch.

- Every pull request that carries the label is rebased in the run, and the label is removed once the request was dealt with. Put it on again to ask again.
- One that conflicts is handed to the jobs that resolve, one in a run, lowest number first, and keeps its label until that is done. The label also asks for a conflict to be tried again that a run gave up on.
- When GitHub refuses the rebase for another reason than a conflict, a comment says why and the label is removed.
- Create the label in the repository yourself. The plugin never puts it on, and `label` of the actions gives it another name or, left empty, turns it off.

### Conflicts

A run names one pull request that conflicts, and two more jobs deal with it:

- **Resolve** has a token that can only read. It checks the pull request out, Claude rebases it with the `rebase` skill, resolves the conflict and runs your checks. What comes out is written to `.claude/pr-rebaser` and passed on as an artifact.
- **Push** has the token of your GitHub App. It runs neither Claude nor any code of your repository. It checks the result, and pushes it or leaves a comment.

The split is there because resolving means running your checks, and with them the code of your dependencies, and that must not happen next to a token that can change your repository.

Before anything is pushed, the push job checks, on its own and from commits it fetched itself:

1. The pull request is still open and its head is the commit the resolution started from.
2. The resolved commits are built on the commit of the base branch, with no merge commit among them.
3. Each of them is a commit of the pull request, in the same order, with the same author, date and message, and changes no file that commit did not change. Commits may be missing, because they became empty. None may be added.
4. **Every file is exactly what git merges on its own, except the files that conflict.**
5. None of the files that conflict is under `.github/`, and none still holds a marker of the conflict.

So what Claude can change is the content of the files that conflicted, outside `.github/`, and nothing else. Whether that content is right no script can tell: your checks do, and whoever reads the comment. The commits that are pushed are made anew by the push job, from the trees, authors and messages of the ones that passed, with your App as their committer.

Then:

- **Resolved:** the branch is pushed with a lease, and a comment in Japanese says how each file was resolved and which checks were run. **Auto-merge stays on**, so the pull request merges once its checks pass. Give `actions/push` `auto-merge-after-resolve: disable` to have auto-merge turned off before the push, for a person to look first.
- **Given up:** a comment says why, and carries a hidden record of the head it was given up for. No later run tries that head again, until someone pushes to the branch or puts the label on. Claude is not even started when a file under `.github/` conflicts, or more than 20 files do.
- **Moved on meanwhile:** when the pull request was pushed to or closed while the jobs ran, the result is dropped, and the next run looks again.

### The GitHub App

The branches are rebased and pushed by a GitHub App of your own. The token of GitHub Actions cannot do it: a branch it updates does not have its checks run, so the pull request would never merge.

Create a GitHub App with these repository permissions, install it on the repository, and store its ID in the variable `PR_REBASER_APP_ID` and a private key in the secret `PR_REBASER_PRIVATE_KEY`:

| Permission | Access | For |
|------------|--------|-----|
| Contents | Read and write | rebasing and pushing the branches |
| Pull requests | Read and write | updating the branches, commenting, removing the label, turning auto-merge off |
| Workflows | Read and write | rebasing a branch that changes a workflow file |

These links open the form to create the App with those permissions filled in and its webhook turned off:

- For your own account: <https://github.com/settings/apps/new?url=https%3A%2F%2Fgithub.com%2Fpraha-inc%2Fclaude-marketplace&webhook_active=false&public=false&contents=write&pull_requests=write&workflows=write>
- For an organization, with its name in place of `ORGANIZATION`: `https://github.com/organizations/ORGANIZATION/settings/apps/new?url=https%3A%2F%2Fgithub.com%2Fpraha-inc%2Fclaude-marketplace&webhook_active=false&public=false&contents=write&pull_requests=write&workflows=write`

The App of the dependency-updater plugin has these permissions as well, and can be used for both.

### The actions

| Action | What it does |
|--------|--------------|
| `actions/rebase` | Reads the pull requests, rebases the ones the label asks for and the oldest one that waits, and names one that conflicts. |
| `actions/resolve` | Decides whether Claude is started for that pull request, before anything of it runs, and gives the step that runs Claude its prompt and its arguments. |
| `actions/push` | Downloads the result, checks it, and pushes it or comments, with a token of your GitHub App. |

- They are used from this repository, as `praha-inc/claude-marketplace/plugins/pr-rebaser/actions/<name>@<ref>`. There are no releases of their own: `@main` is the plugin as it is now, and a commit you have read in its place keeps it there. Use the same `ref` for all three.
- `actions/rebase` has the name of the skill and does not use it: it asks GitHub for the rebase. The skill is what Claude uses in the resolve job.
- **They use no action of anyone else.** Each is a few steps that run the scripts of this plugin with `node`, `git` and `gh`. The checkout, the setup of your project, the step that runs Claude and the upload stay in your workflow, where you choose their versions.
- The token of the App is created by a script of this plugin from the key you pass, for this repository alone, and is revoked when the step is through with it. GitHub is read with the token of the job.

| `actions/rebase` | Default | |
|----------------|---------|---|
| `app-id`, `private-key` | required | The GitHub App. |
| `label` | `rebase` | The label that asks for a pull request. Empty turns it off. |
| `dry-run` | `false` | `true` decides and reports, and changes nothing. The outputs then say what would be done. |

Its outputs are `result` (`rebased`, `in-progress` or `idle`), `pull-request`, the waiting pull request that was rebased, and `conflict`, `conflict-head` and `conflict-base`, which name one pull request that conflicts, for the two other actions. The summary of the job lists every pull request the run looked at, in Japanese.

| `actions/resolve` | Default | |
|-------------------|---------|---|
| `pull-request`, `head`, `base` | required | The outputs `conflict`, `conflict-head` and `conflict-base` of `actions/rebase`. |
| `allowed-tools` | none | What Claude may run besides what the plugin needs: your package manager and whatever your checks are started with, such as `Bash(pnpm:*)`. |

Its outputs are `run` (`true` when Claude is to be started), `reason`, `prompt` and `claude-args`.

| `actions/push` | Default | |
|----------------|---------|---|
| `app-id`, `private-key` | required | The GitHub App. |
| `pull-request`, `head`, `base` | required | As for `actions/resolve`. |
| `auto-merge-after-resolve` | `keep` | `disable` turns auto-merge off before a resolution is pushed. |
| `label` | `rebase` | The same as for `actions/rebase`. |
| `artifact` | `pr-rebaser` | The name the resolve job uploaded its data as. |

### The workflow

```yaml
name: Rebase pull requests

on:
  push:
    branches: [main]
  # Not pull_request: a workflow on pull_request does not run for a pull request that conflicts.
  pull_request_target:
    types: [auto_merge_enabled, labeled]
  # When the checks of the pull request that is on its way fail, the next one is moved on.
  # Name the workflows that run your required checks.
  workflow_run:
    workflows: [CI]
    types: [completed]

# One run at a time: two could rebase two pull requests.
concurrency:
  group: pr-rebaser
  cancel-in-progress: false

jobs:
  rebase:
    name: Rebase
    # Not for another label, not for checks that did not fail, and not for a pull request of a fork.
    if: >-
      (github.event.action != 'labeled' || github.event.label.name == 'rebase')
      && (github.event_name != 'workflow_run' || github.event.workflow_run.conclusion == 'failure')
      && (github.event_name != 'pull_request_target' || github.event.pull_request.head.repo.full_name == github.repository)
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
      pull-requests: read
      checks: read
      statuses: read
    outputs:
      conflict: ${{ steps.rebase.outputs.conflict }}
      conflict-head: ${{ steps.rebase.outputs.conflict-head }}
      conflict-base: ${{ steps.rebase.outputs.conflict-base }}
    steps:
      - name: Rebase the next pull request
        id: rebase
        uses: praha-inc/claude-marketplace/plugins/pr-rebaser/actions/rebase@main
        with:
          app-id: ${{ vars.PR_REBASER_APP_ID }}
          private-key: ${{ secrets.PR_REBASER_PRIVATE_KEY }}

  resolve:
    name: Resolve conflicts
    needs: rebase
    if: needs.rebase.outputs.conflict != ''
    runs-on: ubuntu-latest
    timeout-minutes: 30
    # Code of a pull request runs in this job, so it may restore caches and save none.
    cache-mode: read
    permissions:
      contents: read
      pull-requests: read
    env:
      # The action that runs Claude sets up Node.js as well, and the scripts of the plugin need 24 or later.
      NODE_VERSION: 24
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        with:
          ref: ${{ needs.rebase.outputs.conflict-head }}
          fetch-depth: 0
          persist-credentials: false

      - name: Setup Node.js
        uses: actions/setup-node@v6
        with:
          node-version: 24

      # Before anything of the pull request runs. Every step after this one runs only when `run` is true.
      - name: Prepare the resolution
        id: resolve
        uses: praha-inc/claude-marketplace/plugins/pr-rebaser/actions/resolve@main
        with:
          pull-request: ${{ needs.rebase.outputs.conflict }}
          head: ${{ needs.rebase.outputs.conflict-head }}
          base: ${{ needs.rebase.outputs.conflict-base }}
          # The package manager of the project, and whatever its checks are started with.
          allowed-tools: Bash(pnpm:*)

      # Add the package manager of the project here, and whatever its checks need to run,
      # each step with `if: steps.resolve.outputs.run == 'true'`.

      - name: Run Claude
        if: steps.resolve.outputs.run == 'true'
        uses: anthropics/claude-code-base-action@beta
        env:
          GH_TOKEN: ${{ github.token }}
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          prompt: ${{ steps.resolve.outputs.prompt }}
          claude_args: ${{ steps.resolve.outputs.claude-args }}

      - name: Upload the result
        if: ${{ !cancelled() }}
        uses: actions/upload-artifact@v7
        with:
          name: pr-rebaser
          path: .claude/pr-rebaser
          include-hidden-files: true
          if-no-files-found: ignore
          retention-days: 1

  push:
    name: Push
    needs: [rebase, resolve]
    # Also when the resolve job failed or ran out of time: that is recorded as given up.
    if: ${{ !cancelled() && needs.rebase.outputs.conflict != '' }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
      # To download the result.
      actions: read
    steps:
      - name: Push the resolution
        uses: praha-inc/claude-marketplace/plugins/pr-rebaser/actions/push@main
        with:
          app-id: ${{ vars.PR_REBASER_APP_ID }}
          private-key: ${{ secrets.PR_REBASER_PRIVATE_KEY }}
          pull-request: ${{ needs.rebase.outputs.conflict }}
          head: ${{ needs.rebase.outputs.conflict-head }}
          base: ${{ needs.rebase.outputs.conflict-base }}
```

- **The three jobs belong together.** `actions/rebase` always names a pull request that conflicts, and expects the two other jobs to deal with it. Without them, a pull request that conflicts would be named in every run and never resolved, and one that was asked for with the label would keep its label.
- **`pull_request_target`, not `pull_request`.** GitHub starts no `pull_request` workflow for a pull request that conflicts, so turning auto-merge on for one, or putting the label on it, would start nothing. A `pull_request_target` workflow is always the version on the default branch, so a change to it takes effect once it is merged. See [Trust](#trust) for what that trigger means here.
- **`anthropics/claude-code-base-action`, not `anthropics/claude-code-action`.** The latter refuses to run for a `push`, which is what starts this workflow when a pull request merges. The base action runs for any event and checks nobody: who may start a run is decided by who can merge, turn auto-merge on and label. `claude_code_oauth_token` can be used in place of `anthropic_api_key`.
- **`cache-mode: read`** on the resolve job. A run a `push` started may otherwise write to the caches of the default branch, and code of a pull request runs in that job. It still restores them, so installing is no slower.
- **`actions/resolve` comes before the setup of your project.** Installing dependencies is the first thing that runs code of the pull request, and `actions/resolve` decides before that whether the pull request is one to resolve. Give the setup steps the same `if` as the step that runs Claude.
- `allowed-tools` adds to what Claude may run. The plugin allows what the skill needs: `node` for its scripts, `git`, `gh pr view`, and the tools that read and write files. Your package manager is yours to name.
- `actions/resolve` sets what Claude Code needs in a job, in the environment of the steps that follow: `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`, and `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS` at 15 minutes. One the job has set already is left as it is.
- The `workflow_run` trigger is the only one that names something of your repository: the workflows whose checks are required. Without it, a pull request whose checks failed holds the others up until something else merges.
- `labeled` starts the workflow for every label, and the condition of the job lets only `rebase` through. Change it along with `label`.
- The checkout fetches the whole history, which the rebase needs, and keeps no credential. The push job checks nothing out.
- Add `.claude/pr-rebaser` to your `.gitignore`.

Other triggers can be added, because a run only reads the state: `pull_request_review` (`submitted`), so that an approval moves a pull request on at once, `pull_request_target` with `auto_merge_disabled`, `schedule` as a safety net, and `workflow_dispatch`.

### Trust

- **Who can start what.** A rebase is started by whoever can merge into the default branch, turn auto-merge on, or label a pull request. Labeling needs triage access only, so someone with triage access can have a branch rebased and its conflict resolved, though not decide what the resolution is.
- **`pull_request_target` and code of a pull request.** That combination is known as dangerous, because it runs the code of whoever opened a pull request next to the secrets of the repository. Here it holds because pull requests of forks are left out three times over (the condition of the job, `actions/rebase`, and `actions/resolve` before anything runs), because the resolve job has neither a token that writes nor the key of the App, and because the workflow file cannot be changed by the pull request. A run that a `push` starts runs the same code in the same place, so the trigger adds nothing that was not there. GitHub blocks `pull_request_target` in public repositories unless a policy allows it, and this plugin is not meant for them.
- **What the resolve job holds** is a token that only reads, and the credentials of Claude. The code of your dependencies runs there and can read both, as in any job that runs your tests.
- **What cannot be checked** is the content of the files that conflicted. With auto-merge left on, a resolution merges without a person having looked at it, once your checks pass. `auto-merge-after-resolve: disable` puts a person in between.

## Limits

- A rebase by GitHub makes the commits anew, and so does a resolution. Signatures on the commits do not survive either.
- Whether an approval survives a rebase depends on your branch protection. Where new commits dismiss approvals, a resolved conflict needs a new approval, and the pull request is skipped as waiting for a review until it has one.
- A pull request whose required check failed is not rebased, even when being behind is the reason it failed. Run the check again, rebase it yourself, or put the label on.
- A resolution cannot change a file that does not conflict. When the base branch renamed a function and another file of the pull request calls it, the checks fail and the conflict is left to a person.
- While a conflict is resolved, a pull request behind it may merge first. The resolved branch is then behind again, and is rebased or resolved once more.
- A pull request for which auto-merge was turned on with the token of GitHub Actions merges without starting a `push` workflow, so nothing moves on after it until another trigger comes.
- Up to 300 pull requests that wait or carry the label are read.
