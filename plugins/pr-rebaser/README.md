# pr-rebaser

Keeps the pull requests that wait to merge on top of their base branch.

Where a branch must be up to date before it merges, every merge leaves the other pull requests behind again. Someone then rebases the next one, waits for its checks and its merge, and rebases the one after. This plugin does that waiting and rebasing:

- **A skill**, `/pr-rebaser:rebase`, rebases a branch or a pull request onto its base branch, resolves the conflicts, and pushes with a lease.
- **Actions for GitHub Actions** rebase the pull request that has had auto-merge on the longest, each time another one merges, and any pull request you put the `rebase` label on. A pull request that conflicts with its base branch does not hold the others up: it is skipped, and Claude resolves its conflict in a run of its own.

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

One workflow does two things, in runs of their own:

- **Choosing.** When a pull request merges, when auto-merge is turned on for one, and when the checks of one fail, a run reads the pull requests that wait, and puts the `rebase` label on the one whose turn it is.
- **Rebasing.** When the `rebase` label is put on a pull request, by that run or by a person, a run rebases that pull request. When it conflicts with its base branch, Claude resolves the conflict in the same run.

The label is what connects the two. Because it starts the second run, the event of that run names the pull request, and every job reads there which pull request it is about. Nothing is handed from job to job except whether there is a conflict.

### Which pull request is chosen

The pull requests that **go into the default branch, are open, are no drafts, come from this repository and have auto-merge on** wait in the order auto-merge was turned on for them. A run looks at them from the oldest:

| The pull request | What the run does |
|------------------|-------------------|
| waits for a review, or changes were requested | skips it |
| has a required check that failed | skips it |
| is up to date with the default branch | **stops**: this one merges when its checks pass, and the ones behind it are left alone |
| is behind and conflicts with the default branch | skips it, and puts the label on it for its conflict to be resolved |
| is behind and does not conflict | **puts the label on it for a rebase, and stops** |

So one pull request is rebased at a time, and none while another one is on its way. Rebasing all of them at once would be wasted: one merges, and the rest are behind again.

- Each run reads the state from GitHub anew, so it does not matter which event started it.
- One conflict is asked to be resolved in a run. A head whose conflict a run gave up on, or that GitHub refused to rebase, is skipped until someone pushes to the branch or puts the label on.
- A pull request that is chosen and carries the label already has it taken off and put on again. A run takes the label off as soon as it begins, so one that is still on belongs to a run that has not begun, or never did, and putting it on anew starts one.
- Turning auto-merge off and on again puts a pull request at the end.
- Where the default branch requires no check at all, every check counts.
- A workflow can run more than once for the same commit, when another event starts it again: the base branch of the pull request changes, or a label is put on. GitHub judges a required check by the newest of those runs, and so does this plugin. A check that failed in an older run does not hold the pull request back.
- A pull request that goes into another branch does not wait in line. Put the label on it yourself.

### The `rebase` label

Put the label `rebase` on a pull request yourself to have that one rebased now, whatever waits: without auto-merge, as a draft, with failed checks, into any base branch. It is the same request the choosing run makes, and it is dealt with the same way:

- The pull request is rebased by GitHub, on its side, as the "Update with rebase" button does it. The action checks nothing out and runs no code of the repository.
- **The label is removed as soon as a run takes the request on**, before anything else is done. So it never stays behind when a run fails or is cancelled, and a label on a pull request means a request no run has begun with. Put it on again to ask again, also while a conflict is still being resolved: the new run waits for the one that is going.
- A label a person puts on also asks for what a run gave up on or GitHub refused before to be tried again. One the App puts on does not.
- When GitHub refuses the rebase for another reason than a conflict, a comment says why. The comment carries a hidden record of the head, and that head is not chosen again.
- When someone pushes to the pull request while its conflict is resolved, the result is dropped and the label is put on again, which starts a run for the new head.
- Nothing happens for a pull request of a fork. Its label stays.
- **Create the label in the repository yourself.** `label` of the actions gives it another name. Change the conditions of the workflow along with it.

### Conflicts

When the pull request conflicts with its base branch, two more jobs of the run deal with it:

- **Resolve** has a token that can only read. It checks the pull request out, and Claude rebases it with the `rebase` skill in a git worktree of its own, resolves the conflict and runs your checks there. What comes out is written to a directory outside the checkout, in the temporary directory of the runner, and passed on as an artifact.
- **Push** has the token of your GitHub App. It runs neither Claude nor any code of your repository. It checks the result, and pushes it or leaves a comment.

The split is there because resolving means running your checks, and with them the code of your dependencies, and that must not happen next to a token that can change your repository.

Before anything is pushed, the push job checks, on its own and from commits it fetched itself:

1. The pull request is the one the label was put on, it is still open, and its head is the commit it had then. Both are read from the event, never from the artifact.
2. The resolved commits are built on a commit of the base branch, with no merge commit among them.
3. Each of them is a commit of the pull request, in the same order, with the same author, date and message, and changes no file that commit did not change. Commits may be missing, because they became empty. None may be added.
4. **Every file is exactly what git merges on its own, except the files that conflict.**
5. None of the files that conflict is under `.github/`, and none still holds a marker of the conflict.

So what Claude can change is the content of the files that conflicted, outside `.github/`, and nothing else. Whether that content is right no script can tell: your checks do, and whoever reads the comment. The commits that are pushed are made anew by the push job, from the trees, authors and messages of the ones that passed, with your App as their committer.

Then:

- **Resolved:** the branch is pushed with a lease, and a comment in Japanese says how each file was resolved and which checks were run. **Auto-merge stays on**, so the pull request merges once its checks pass. Give `actions/push` `auto-merge-after-resolve: disable` to have auto-merge turned off before the push, for a person to look first.
- **Given up:** a comment says why, and carries a hidden record of the head it was given up for. That head is not chosen again, until someone pushes to the branch or puts the label on. Claude is not even started when a file under `.github/` conflicts, or more than 20 files do.
- **Moved on meanwhile:** when the pull request was pushed to while the jobs ran, the result is dropped, and the label is put on again. When it was closed, nothing is done.

### The GitHub App

The label is put on, and the branches are rebased and pushed, by a GitHub App of your own. The token of GitHub Actions cannot do it: a label it puts on starts no workflow, and a branch it updates does not have its checks run, so the pull request would never merge.

Create a GitHub App with these repository permissions, install it on the repository, and store its ID in the variable `PR_REBASER_APP_ID` and a private key in the secret `PR_REBASER_PRIVATE_KEY`:

| Permission | Access | For |
|------------|--------|-----|
| Contents | Read and write | rebasing and pushing the branches |
| Pull requests | Read and write | updating the branches, putting the label on and taking it off, commenting, turning auto-merge off |
| Workflows | Read and write | rebasing a branch that changes a workflow file |

These links open the form to create the App with those permissions filled in and its webhook turned off:

- For your own account: <https://github.com/settings/apps/new?url=https%3A%2F%2Fgithub.com%2Fpraha-inc%2Fclaude-marketplace&webhook_active=false&public=false&contents=write&pull_requests=write&workflows=write>
- For an organization, with its name in place of `ORGANIZATION`: `https://github.com/organizations/ORGANIZATION/settings/apps/new?url=https%3A%2F%2Fgithub.com%2Fpraha-inc%2Fclaude-marketplace&webhook_active=false&public=false&contents=write&pull_requests=write&workflows=write`

The App of the dependency-updater plugin has these permissions as well, and can be used for both.

### The actions

| Action | Runs when | What it does |
|--------|-----------|--------------|
| `actions/select` | a pull request merges, auto-merge is turned on, checks fail | Reads the pull requests that wait, and puts the label on the one whose turn it is, and on one that conflicts. |
| `actions/rebase` | the label is put on | Takes the label off, rebases the pull request it was put on, and says whether it conflicts. |
| `actions/resolve` | it conflicts | Decides whether Claude is started for that pull request, before anything of it runs, and gives the step that runs Claude its prompt and its arguments. |
| `actions/push` | it conflicts | Downloads the result, checks it, and pushes it or comments, with a token of your GitHub App. |

- They are used from this repository, as `praha-inc/claude-marketplace/plugins/pr-rebaser/actions/<name>@<ref>`. There are no releases of their own: `@main` is the plugin as it is now, and a commit you have read in its place keeps it there. Use the same `ref` for all four.
- **None of them is told which pull request it is about.** `actions/rebase`, `actions/resolve` and `actions/push` read it from the event that started the run, each for itself.
- `actions/rebase` has the name of the skill and does not use it: it asks GitHub for the rebase. The skill is what Claude uses in the resolve job.
- **They use no action of anyone else.** Each is a few steps that run the scripts of this plugin with `node`, `git` and `gh`. The checkout, the setup of your project, the step that runs Claude and the upload stay in your workflow, where you choose their versions.
- The token of the App is created by a script of this plugin from the key you pass, for this repository alone, and is revoked when the step is through with it. GitHub is read with the token of the job.

| `actions/select` | Default | |
|------------------|---------|---|
| `app-id`, `private-key` | required | The GitHub App. |
| `label` | `rebase` | The label that asks for a pull request. |
| `dry-run` | `false` | `true` decides and reports, and puts no label on. The outputs then say what would be asked for. |

Its outputs are `result` (`requested`, `in-progress` or `idle`), `pull-request`, the waiting pull request that was asked to be rebased, and `conflict`, the one whose conflict was asked to be resolved. The summary of the job lists every pull request the run looked at, in Japanese.

| `actions/rebase` | Default | |
|------------------|---------|---|
| `app-id`, `private-key` | required | The GitHub App. |
| `label` | `rebase` | The same as for `actions/select`. |

Its outputs are `result` (`rebased`, `current`, `conflict`, `refused` or `skipped`) and `conflict` (`true` when the two other jobs are to deal with the pull request).

| `actions/resolve` | Default | |
|-------------------|---------|---|
| `allowed-tools` | none | What Claude may run besides what the plugin needs: your package manager and whatever your checks are started with, such as `Bash(pnpm:*)`. |

Its outputs are `data` (the directory the result is written to, for the step that uploads it), `run` (`true` when Claude is to be started), `reason`, `prompt` and `claude-args`.

| `actions/push` | Default | |
|----------------|---------|---|
| `app-id`, `private-key` | required | The GitHub App. |
| `auto-merge-after-resolve` | `keep` | `disable` turns auto-merge off before a resolution is pushed. |
| `label` | `rebase` | The same as for `actions/select`. It is only put on again here, when the pull request was pushed to meanwhile. |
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
  # When the checks of the pull request that is on its way fail, the next one is chosen.
  # Name the workflows that run your required checks.
  workflow_run:
    workflows: [CI]
    types: [completed]

# One run that chooses at a time, and one run for each pull request the label was put on.
# A run for another label gets a group of its own, so that it cancels no run that waits.
concurrency:
  group: >-
    pr-rebaser-${{
    github.event.action == 'labeled'
    && (github.event.label.name == 'rebase' && github.event.pull_request.number || github.run_id)
    || 'select'
    }}
  cancel-in-progress: false

jobs:
  select:
    name: Choose the next pull request
    # Not when a label was put on, not for checks that did not fail, and not for a pull request of a fork.
    if: >-
      github.event.action != 'labeled'
      && (github.event_name != 'workflow_run' || github.event.workflow_run.conclusion == 'failure')
      && (github.event_name != 'pull_request_target' || github.event.pull_request.head.repo.full_name == github.repository)
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
      pull-requests: read
      checks: read
      statuses: read
      # To tell which run of a workflow a check belongs to.
      actions: read
    steps:
      - name: Choose the next pull request
        uses: praha-inc/claude-marketplace/plugins/pr-rebaser/actions/select@main
        with:
          app-id: ${{ vars.PR_REBASER_APP_ID }}
          private-key: ${{ secrets.PR_REBASER_PRIVATE_KEY }}

  rebase:
    name: Rebase
    # When the label was put on a pull request of this repository.
    if: >-
      github.event_name == 'pull_request_target'
      && github.event.action == 'labeled'
      && github.event.label.name == 'rebase'
      && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
      pull-requests: read
    outputs:
      conflict: ${{ steps.rebase.outputs.conflict }}
    steps:
      - name: Rebase the pull request
        id: rebase
        uses: praha-inc/claude-marketplace/plugins/pr-rebaser/actions/rebase@main
        with:
          app-id: ${{ vars.PR_REBASER_APP_ID }}
          private-key: ${{ secrets.PR_REBASER_PRIVATE_KEY }}

  resolve:
    name: Resolve conflicts
    needs: rebase
    if: needs.rebase.outputs.conflict == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 30
    # Code of a pull request runs in this job, so it may restore caches and save none.
    cache-mode: read
    permissions:
      contents: read
      pull-requests: read
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        with:
          # The head the pull request had when the label was put on.
          ref: ${{ github.event.pull_request.head.sha }}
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
          # The package manager of the project, and whatever its checks are started with.
          allowed-tools: Bash(pnpm:*)

      # Add the package manager of the project here, and whatever its checks need to run,
      # each step with `if: steps.resolve.outputs.run == 'true'`.

      - name: Run Claude
        if: steps.resolve.outputs.run == 'true'
        uses: anthropics/claude-code-action@v1
        env:
          GH_TOKEN: ${{ github.token }}
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          # The token of the job, which only reads.
          github_token: ${{ github.token }}
          # The App that puts the label on, and every bot whose pull requests are to be resolved.
          allowed_bots: your-app-slug
          restrict_untrusted_prs: false
          prompt: ${{ steps.resolve.outputs.prompt }}
          claude_args: ${{ steps.resolve.outputs.claude-args }}

      - name: Upload the result
        if: ${{ !cancelled() }}
        uses: actions/upload-artifact@v7
        with:
          name: pr-rebaser
          path: ${{ steps.resolve.outputs.data }}
          if-no-files-found: ignore
          retention-days: 1

  push:
    name: Push
    needs: [rebase, resolve]
    # Also when the resolve job failed or ran out of time: that is recorded as given up.
    if: ${{ !cancelled() && needs.rebase.outputs.conflict == 'true' }}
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
```

- **The four jobs belong together.** `select` only puts the label on, and expects `rebase` to start for it. `rebase` says that a pull request conflicts, and expects the two other jobs to deal with it. Without them, nothing is done about a pull request that conflicts.
- **A run does one of the two things.** One that an event other than the label starts runs `select` and skips the rest. One that the label starts skips `select` and runs `rebase`, and `resolve` and `push` when there is a conflict. So a pull request whose turn it is shows two runs: the one that chose it, and its own.
- **The label has to be put on by the App, or by a person.** What the token of GitHub Actions does starts no workflow, so a label another workflow puts on with that token asks for nothing.
- **`pull_request_target`, not `pull_request`.** GitHub starts no `pull_request` workflow for a pull request that conflicts, so putting the label on one would start nothing. A `pull_request_target` workflow is always the version on the default branch, so a change to it takes effect once it is merged. See [Trust](#trust) for what that trigger means here.
- **The concurrency group** keeps two runs from choosing at once, and two runs from dealing with the same pull request at once. A group holds one run that waits, and a newer one takes its place: that is harmless here, because the two would do the same. A run for another label must not take the place of one that waits for `rebase`, so it gets a group of its own, named after the run.
- **`anthropics/claude-code-action` runs Claude**, as it does for dependency-updater. `claude_code_oauth_token` can be used in place of `anthropic_api_key`.
  - `github_token` is the token of the job. Without it the action asks for a token of Claude's own GitHub App, and the resolve job is to hold nothing that writes.
  - `allowed_bots` names your App, with its slug in place of `your-app-slug`: whenever `select` put the label on, the App started the run, and the action does not run for a bot it was not told about. When your App puts the label on a pull request that another bot opened, that bot has to be named too, such as `renovate`, separated by commas.
  - `restrict_untrusted_prs: false` is needed for the pull requests a bot opened. For those the action refuses to run `node` and the package manager, which is the first thing the skill does. It is safe to turn off here because the job holds a token that can only read.
  - The action checks who started the run. Someone who put the label on without write access has the branch rebased, but Claude is not started for them: the resolve job fails, and the conflict is recorded as given up.
- **Claude works in a git worktree**, `.claude/worktrees/rebase-<number>` in the checkout. Before Claude starts, the action replaces `.claude/`, `CLAUDE.md` and other files Claude reads with the ones of the base branch, so the checkout holds changes that are not committed, and Claude runs with the configuration of the base branch. The worktree holds the pull request as it is.
  - Your setup steps provide the tools: the runtime and the package manager. Claude installs the dependencies in the worktree itself, after the rebase.
  - If your checks read a file that git ignores, such as an `.env` that a step of the job writes, name it in the environment variable `PR_REBASER_COPY` of the step that runs Claude, as a path from the root of the repository, one on a line. The worktree gets a copy. The code of the pull request runs next to it, so do not name a file that holds a secret.
  - If your checks read a submodule, check it out in the job. The worktree gets the submodules the checkout has, cloned from the checkout.
  - The arguments `actions/resolve` hands to Claude hold `--permission-mode auto`: the action leaves it out once `allowed_bots` is set, and Claude could then not write under `.claude/`.
- **`cache-mode: read`** on the resolve job. Code of a pull request runs in that job, and it must not write to the caches other runs restore. It still restores them, so installing is no slower.
- **`actions/resolve` comes before the setup of your project.** Installing dependencies is the first thing that runs code of the pull request, and `actions/resolve` decides before that whether the pull request is one to resolve. Give the setup steps the same `if` as the step that runs Claude.
- `allowed-tools` adds to what Claude may run. The plugin allows what the skill needs: `node` for its scripts, `git`, `gh pr view`, and the tools that read and write files. Your package manager is yours to name.
- `actions/resolve` sets what Claude Code needs in a job, in the environment of the steps that follow: `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`, and `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS` at 15 minutes. One the job has set already is left as it is.
- The `workflow_run` trigger is the only one that names something of your repository: the workflows whose checks are required. Without it, a pull request whose checks failed holds the others up until something else merges.
- `labeled` starts the workflow for every label, and the conditions let only `rebase` through: the group, and the two conditions of `select` and `rebase`. Change them along with `label`.
- The checkout fetches the whole history, which the rebase needs, and keeps no credential. The push job checks nothing out.
- The result of the resolve job lies outside the checkout, in the temporary directory of the runner. `data` of `actions/resolve` names the directory, and the step that uploads takes it from there. Nothing is added to your repository, and nothing to its `.gitignore`.

Other triggers can be added for the choosing, because that job only reads the state: `pull_request_review` (`submitted`), so that an approval moves a pull request on at once, `pull_request_target` with `auto_merge_disabled`, `schedule` as a safety net, and `workflow_dispatch`.

### Trust

- **Who can start what.** A rebase is started by whoever can merge into the default branch, turn auto-merge on, or label a pull request. Labeling needs triage access only, so someone with triage access can have a branch rebased. Claude is only started when whoever put the label on can write to the repository, or is a bot the workflow names: the action that runs Claude checks that.
- **Which pull request a run is about** is what the event says that started it: the pull request the label was put on, and the head it had then. `actions/rebase`, `actions/resolve` and `actions/push` each read it there. The artifact of the resolve job can name no other pull request and no other head, and the commit of the base branch it names is only taken when it is one of that branch.
- **`pull_request_target` and code of a pull request.** That combination is known as dangerous, because it runs the code of whoever opened a pull request next to the secrets of the repository. Here it holds because pull requests of forks are left out three times over (the conditions of the jobs, `actions/rebase`, and `actions/resolve` before anything runs), because the resolve job has neither a token that writes nor the key of the App, and because the workflow file cannot be changed by the pull request. GitHub blocks `pull_request_target` in public repositories unless a policy allows it, and this plugin is not meant for them.
- **What Claude is configured by** is the base branch: the action that runs Claude puts its `.claude/` and `CLAUDE.md` in place of the ones of the pull request, so the settings and hooks Claude starts with are not the ones of the pull request. The files of the pull request, its `CLAUDE.md` among them, are still in the worktree Claude reads.
- **What the resolve job holds** is a token that only reads, and the credentials of Claude. The code of your dependencies runs there and can read both, as in any job that runs your tests.
- **What cannot be checked** is the content of the files that conflicted. With auto-merge left on, a resolution merges without a person having looked at it, once your checks pass. `auto-merge-after-resolve: disable` puts a person in between.

## Limits

- A rebase by GitHub makes the commits anew, and so does a resolution. Signatures on the commits do not survive either.
- Whether an approval survives a rebase depends on your branch protection. Where new commits dismiss approvals, a resolved conflict needs a new approval, and the pull request is skipped as waiting for a review until it has one.
- A pull request whose required check failed is not chosen, even when being behind is the reason it failed. Run the check again, rebase it yourself, or put the label on.
- A resolution cannot change a file that does not conflict. When the base branch renamed a function and another file of the pull request calls it, the checks fail and the conflict is left to a person.
- While a conflict is resolved, a pull request behind it may merge first. The resolved branch is then behind again, and is rebased or resolved once more.
- A rebase takes two runs, one that chooses and one that rebases, so it starts some seconds later than a single run would. The label shows up on the pull request each time, put on and taken off.
- The label does not show that a conflict is being resolved: it is off by then. The run does, and the comment that follows.
- When GitHub refuses to rebase the pull request that was chosen, the next one is only chosen by the next run that chooses: the next merge, auto-merge turned on, or failed checks. A `schedule` trigger shortens that wait.
- A pull request for which auto-merge was turned on with the token of GitHub Actions merges without starting a `push` workflow, so nothing is chosen after it until another trigger comes.
- Up to 300 pull requests that wait are read.
