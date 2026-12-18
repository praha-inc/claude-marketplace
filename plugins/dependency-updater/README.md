# dependency-updater

A Claude Code plugin that updates dependencies in batches. It opens one pull request for each group of updates your [Renovate](https://docs.renovatebot.com/) configuration defines.

Before a pull request is opened, its updates are tried: they are installed, the scripts of your repository are run with them, and the release notes of every dependency are read against your code. A dependency that needs more than a new version, because it breaks a script or because its notes announce a change your code would have to follow, is moved to a pull request of its own, and the change to your code is made there for you to review. So is one whose new version brings a better way to write code you have: that code is rewritten there. The rest of the group is opened without it, and can merge on its own.

The same look leaves a summary of each update behind: a line in the description of its pull request, and a page with the rest, so that you can tell what a group holds without opening the release notes of every dependency.

Once a pull request is open, it can be changed with a comment: `/deps`, followed by what to do.

What is written for people to read is in Japanese: the descriptions of the pull requests, the comments on them and the pages, the text of this plugin and what Claude writes there alike, whatever language the repository is written in. The titles of the pull requests follow the ones Renovate gives, and are not translated.

Renovate is used to find the updates and to read your configuration, but not to open pull requests: it runs locally, as a command, and changes nothing. That is what lets a group lose one dependency without a change to the configuration.

**Who this is for.** A private repository where everyone who can write or comment is trusted: a comment on a pull request is followed as an instruction, and what the description of a pull request says about itself is believed. Do not use it on a public repository, or on one that takes pull requests from forks. The dependencies are not trusted: see [What is guarded, and what is not](#what-is-guarded-and-what-is-not).

## Installation

```
/plugin marketplace add praha-inc/claude-marketplace
/plugin install dependency-updater@praha-claude-marketplace
```

Add `.claude/deps` and `.claude/worktrees` to the `.gitignore` of the repository: the plugin keeps the data of a run and its git worktrees there.

## Usage

Prepare the pull requests of all groups:

```
/dependency-updater:update [--base <branch>] [--plan] [--resume] [--concurrency <n>]
```

- `--plan` stops once it is decided which pull requests there will be, and reports that. `--resume` goes on from there, or from a run that was cut short.
- `--concurrency <n>` lets that many agents install dependencies and run scripts at the same time. The default is one, because tests that share a database or a port fail for reasons of their own when two worktrees run them at once. Raise it where that is safe.

Change a pull request of this plugin, because its checks failed or because you want something done to it:

```
/dependency-updater:fix 123
/dependency-updater:fix 123 Use the new `createRoot` API instead of `render`.
```

Neither skill pushes or opens anything. What a skill prepares is in `.claude/deps`, and one script puts it on GitHub. A skill ends by showing the command:

```sh
node <plugin>/scripts/publish.ts --dry-run
node <plugin>/scripts/publish.ts
```

`--dry-run` builds the commits and writes the description of each pull request, and its page, next to the data, without changing anything. Run by hand, the pull requests are opened by your own account, and so are their pages published.

### What decides the groups

Your Renovate configuration does. The plugin reads from it, for each branch Renovate would create: the updates on it, the title of the pull request, its labels, and whether it may merge on its own. To put all updates of one kind together, define the groups there:

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": ["config:recommended", ":automergeMinor"],
  "separateMinorPatch": true,
  "packageRules": [
    { "matchUpdateTypes": ["patch", "pin", "pinDigest", "digest"], "groupName": "patch updates" },
    { "matchUpdateTypes": ["minor"], "groupName": "minor updates" },
    { "matchUpdateTypes": ["major"], "groupName": "major updates" }
  ]
}
```

Settings that decide when Renovate itself would act, such as `schedule`, `prHourlyLimit` and `prConcurrentLimit`, have no effect: the plugin acts when it is run. `minimumReleaseAge` is respected, and an update that has not met it yet is left out.

### Which scripts are run

Nothing is configured. The skills read what checks a change from two places: the `scripts` of the `package.json` at the root of the repository, and the workflows that run the checks of a pull request. What your checks run is run, because those checks are what blocks a merge. A command that is not a check, such as a deployment, is left out.

Whatever the scripts need besides the code, such as a database, has to be there when the skill starts: in a step of the workflow before it, or in your own environment.

### Asking for a change with a comment

On a pull request of this plugin, a comment that starts with `/deps` is an instruction:

```
/deps Put react and react-dom into a pull request of their own.
```

```
/deps Rebuild this on the current main.
```

```
/deps Use the bright color variants picocolors added, in src/log.js.
```

- The comment has to start with `/deps`, followed by a space or a line break and by what to do. A comment that names `/deps` further on starts nothing, and neither does `/deps` alone.
- A change to the code never goes into a group. Asked for one on a group, the plugin moves the dependencies it is about to a pull request of their own and makes the change there.
- What has nothing to do with the dependency updates of the pull request is not done, and a comment says so.
- Comments on a line of the diff (review comments) start nothing.

## In GitHub Actions

Two workflows run the two skills: one on a schedule, and one when the checks of a pull request of this plugin complete or a `/deps` comment is left on it. Each has the same two halves:

- **Prepare** has a token that can only read. Claude runs here, with the code of the updated dependencies. What should happen is written to `.claude/deps`, as patches and a list of actions, and passed on as an artifact.
- **Publish** runs one script of this plugin, with a token that can write. It runs neither Claude nor any code of your repository or its dependencies.

The split is there because trying an update means running a dependency that was released days ago, and that must not happen next to a token that can change your repository.

### The GitHub App

The pull requests are opened by a GitHub App of your own. The token of GitHub Actions cannot do it: it may not change workflow files, which an update of an action does, and the pull requests it opens do not start your checks.

Create a GitHub App with these repository permissions, install it on the repository, and store its ID in the variable `DEPENDENCY_UPDATER_APP_ID` and a private key in the secret `DEPENDENCY_UPDATER_PRIVATE_KEY`:

| Permission | Access | For |
|------------|--------|-----|
| Contents | Read and write | pushing the branches |
| Pull requests | Read and write | opening, updating and closing the pull requests, commenting, and publishing their pages |
| Workflows | Read and write | updating actions in workflow files |
| Actions | Read and write | running failed jobs again |

These links open the form to create the App with those permissions filled in and its webhook turned off. Give it a name, check that the four permissions are set as in the table, create it, generate a private key on its page, and install it on the repository:

- For your own account: <https://github.com/settings/apps/new?url=https%3A%2F%2Fgithub.com%2Fpraha-inc%2Fclaude-marketplace&webhook_active=false&public=false&contents=write&pull_requests=write&workflows=write&actions=write>
- For an organization, with its name in place of `ORGANIZATION`: `https://github.com/organizations/ORGANIZATION/settings/apps/new?url=https%3A%2F%2Fgithub.com%2Fpraha-inc%2Fclaude-marketplace&webhook_active=false&public=false&contents=write&pull_requests=write&workflows=write&actions=write`

One App of an organization serves all of its repositories: install it on each, and store its ID and key as a variable and a secret of the organization, so that nobody has to handle the key for a single repository.

### The actions

The steps that belong to the plugin are actions in its directory, so a workflow holds little more than the jobs, their permissions and the setup of your project:

| Action | What it does |
|--------|--------------|
| `actions/update` | Gets the job ready for the `update` skill, and gives the step that runs Claude its prompt and its arguments. |
| `actions/fix` | Reads from the event which pull request the run is about, decides whether there is anything to do, and gives the step that runs Claude its prompt and its arguments. |
| `actions/publish` | Downloads the data, creates a token of your GitHub App, and publishes with it: the branches, the pull requests and their pages. |

- They are used from this repository, as `praha-inc/claude-marketplace/plugins/dependency-updater/actions/<name>@<ref>`. There are no releases of their own to follow: `@main` is the plugin as it is now, and a commit you have read in its place keeps it there. Use the same `ref` for every action of a workflow, so that Claude and the publish job run the same scripts.
- **They use no action of anyone else.** Each is a few steps that run the scripts of this plugin with `node`, `git` and `gh`. The steps that need an action of someone else stay in your workflow, where you choose their versions: the checkout, the setup of your project, the step that runs Claude, and the upload of the data.
- Renovate sees them as dependencies of your workflows, as it does every action. Where your configuration pins actions to commits, `@main` is pinned as well, and moved on when `main` moves, in the group your configuration puts such updates into.
- They need Node.js 24 or later in the job, which a runner of GitHub holds. The token of the GitHub App is created by a script of this plugin from the key you pass, for this repository alone, and is revoked when the publish job is through with it.

### Updating

```yaml
name: Update dependencies

on:
  schedule:
    - cron: '0 0 * * 1'
  workflow_dispatch:

# One run at a time: two would rebuild the same branches.
concurrency:
  group: dependency-updater
  cancel-in-progress: false

jobs:
  prepare:
    name: Prepare
    runs-on: ubuntu-latest
    timeout-minutes: 120
    permissions:
      contents: read
      pull-requests: read
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        with:
          fetch-depth: 0

      - name: Setup Node.js
        uses: actions/setup-node@v6
        with:
          node-version: 24

      # Add the package manager of the project here, such as pnpm/action-setup, and
      # whatever its scripts need to run, such as a database.

      - name: Prepare the run
        id: deps
        uses: praha-inc/claude-marketplace/plugins/dependency-updater/actions/update@main
        with:
          # The package manager of the project, and whatever its scripts are started with.
          allowed-tools: Bash(pnpm:*)

      - name: Run Claude
        uses: anthropics/claude-code-action@v1
        env:
          GH_TOKEN: ${{ github.token }}
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          github_token: ${{ github.token }}
          prompt: ${{ steps.deps.outputs.prompt }}
          claude_args: ${{ steps.deps.outputs.claude-args }}

      - name: Upload the data
        uses: actions/upload-artifact@v4
        with:
          name: dependency-updater
          path: .claude/deps
          include-hidden-files: true

  publish:
    name: Publish
    needs: prepare
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      # To download the data.
      actions: read
    steps:
      - name: Publish
        uses: praha-inc/claude-marketplace/plugins/dependency-updater/actions/publish@main
        with:
          app-id: ${{ vars.DEPENDENCY_UPDATER_APP_ID }}
          private-key: ${{ secrets.DEPENDENCY_UPDATER_PRIVATE_KEY }}
```

- `claude_code_oauth_token` can be used in place of `anthropic_api_key`.
- No model is named, so the action that runs Claude uses its default one. To choose another, write `claude_args` over several lines and add `--model` after the output of `actions/update`.
- `allowed-tools` adds to what Claude may run. The plugin allows what its skills need: `node` to run its scripts, `git` for the worktrees, and the tools that read and write files and start the agents. Your package manager is yours to name, as a whole, because the dependencies are installed and your scripts are run. Add what your scripts are started with when it is something else, separated by commas.
- `actions/update` sets what Claude Code needs in a job, in the environment of the steps that follow. `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` keeps it from moving a command or an agent to the background: the session is over when Claude ends its turn, and what still runs then never reports. `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS` are set to 15 minutes, because a command inside an agent is otherwise stopped after 120 seconds. When your scripts take longer, set both in the `env` of the job, and the action leaves them as they are.
- The arguments it hands to Claude keep it from reading the environment of a process, where the token of the step is, and from the tools that put work off until later. Nothing is later in a job: what is not finished when Claude ends its turn is not published, and the publish job says so with a warning.
- The plugin is loaded from where the runner put the action, so nothing of it is checked out into your workspace.
- Renovate looks up releases on github.com with the token of the job (`GH_TOKEN`), which it needs for GitHub Actions and for presets it loads from a repository, and the release notes are read with the same token. For a private registry, pass Renovate its credentials through the environment, for example `RENOVATE_HOST_RULES`.
- The checkout fetches the whole history, because the commits are built on the commit the run began on. `actions/update` refuses a checkout that holds less.
- If your scripts read a file that git ignores, such as an `.env` that a step of the job writes, name it in the environment variable `DEPENDENCY_UPDATER_COPY` of the step that runs Claude, as a path from the root of the repository, one on a line. The scripts run in git worktrees, which only hold what is committed, and each worktree gets a copy of the file. The code of the updated dependencies runs next to the copy and can read it, so do not name a file that holds a secret.
- If your scripts read a submodule, check it out in the prepare job. A worktree gets the submodules the checkout has, cloned from the checkout.
- `actions/publish` also publishes the pages of [What an update changes](#what-an-update-changes), one for each pull request, as an [artifact of the pull request](https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/adding-artifacts-to-a-pull-request). No job and no step of the workflow is needed for them. A pull request is not kept back for its page: when GitHub does not take one, the pull request carries its one line for each update and no link, and the job says so in its output.
- The publish job checks nothing out. `actions/publish` clones the repository itself, with the token of the App, so that nothing a step left in the workspace has a part in what is pushed.
- For another base branch than the default one, give `base` to `actions/update` and to `actions/publish`.

### Fixing

```yaml
name: Fix dependency updates

on:
  # The workflows that run the checks of a pull request, by their names.
  workflow_run:
    workflows: [CI]
    types: [completed]
  # A comment that asks for a change: `/deps`, followed by what to do.
  issue_comment:
    types: [created]

# One run for each pull request at a time. A second run for the same one waits for the first.
# A comment that does not start with `/deps` gets a group of its own, so that it cancels no run that waits.
concurrency:
  group: >-
    dependency-updater-fix-${{
    (github.event_name == 'issue_comment' && !startsWith(github.event.comment.body, '/deps') && github.run_id) ||
    github.event.issue.number ||
    github.event.workflow_run.pull_requests[0].number ||
    github.event.workflow_run.head_branch
    }}
  cancel-in-progress: false

jobs:
  prepare:
    name: Prepare
    # The checks of a branch of this plugin in this repository (`renovate/` is the `branchPrefix` of the
    # Renovate configuration), whatever their conclusion. Or a comment on a pull request that starts with `/deps`.
    if: >-
      (github.event_name == 'workflow_run' &&
        github.event.workflow_run.head_repository.full_name == github.repository &&
        startsWith(github.event.workflow_run.head_branch, 'renovate/')) ||
      (github.event_name == 'issue_comment' && github.event.issue.pull_request && startsWith(github.event.comment.body, '/deps'))
    runs-on: ubuntu-latest
    timeout-minutes: 120
    permissions:
      contents: read
      pull-requests: read
      actions: read
      checks: read
      statuses: read
    outputs:
      run: ${{ steps.deps.outputs.run }}
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        with:
          fetch-depth: 0

      - name: Setup Node.js
        uses: actions/setup-node@v6
        with:
          node-version: 24

      # Add the package manager of the project here, and whatever its checks need to run.

      # Decides whether there is anything to do, and writes no file. Claude is not started
      # when there is not: a check still runs, none failed, or the comment is no instruction.
      - name: Read the state
        id: deps
        uses: praha-inc/claude-marketplace/plugins/dependency-updater/actions/fix@main
        with:
          allowed-tools: Bash(pnpm:*)

      - name: Run Claude
        if: steps.deps.outputs.run == 'true'
        uses: anthropics/claude-code-action@v1
        env:
          GH_TOKEN: ${{ github.token }}
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          github_token: ${{ github.token }}
          # The checks that completed were started by the App that pushed the branch.
          allowed_bots: your-app-slug
          # The App opened the pull request, and the action would otherwise refuse to run
          # node and the package manager for a comment on it.
          restrict_untrusted_prs: false
          prompt: ${{ steps.deps.outputs.prompt }}
          claude_args: ${{ steps.deps.outputs.claude-args }}

      - name: Upload the data
        if: steps.deps.outputs.run == 'true'
        uses: actions/upload-artifact@v4
        with:
          name: dependency-updater
          path: .claude/deps
          include-hidden-files: true
          if-no-files-found: ignore

  publish:
    name: Publish
    needs: prepare
    if: needs.prepare.outputs.run == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      # To download the data.
      actions: read
    steps:
      - name: Publish
        uses: praha-inc/claude-marketplace/plugins/dependency-updater/actions/publish@main
        with:
          app-id: ${{ vars.DEPENDENCY_UPDATER_APP_ID }}
          private-key: ${{ secrets.DEPENDENCY_UPDATER_PRIVATE_KEY }}
```

- `allowed_bots` names your App, with its slug in place of `your-app-slug`. The checks that completed were started by the App that pushed the branch, and the action that runs Claude does not run for a bot it was not told about.
- `restrict_untrusted_prs: false` is needed for the comments. The App opened the pull request, and for a comment on a pull request a bot opened, the action refuses to run `node` and the package manager, which is the first thing the skill does. It is safe to turn off here because the job holds a token that can only read, and runs the same code without that limit when checks complete.
- The arguments `actions/fix` hands to Claude hold `--permission-mode auto`, because the action that runs Claude leaves it out once `allowed_bots` is set, and Claude could then not write to `.claude/deps`.
- `actions/fix` decides whether Claude is started, and writes nothing. The skill reads the state again when it starts, and prepares its data then: for a comment, the action that runs Claude replaces `.claude/` with the one of the base branch before Claude starts, so nothing a step put there earlier would be left.
- Which pull request a run is about is read from the event, in the prepare job and again in the publish job: the pull request that was commented on, or the branch whose checks completed. The comment is read from the event as well, and is never put into a command.
- A concurrency group holds one run that waits, and a newer run takes its place and cancels it. Every comment on a pull request starts this workflow, the answers of the plugin among them, and a run whose job is skipped enters the group all the same. So a comment that does not start with `/deps` is given a group of its own, named after the run: it would otherwise cancel a request or a fix that waits for the run before it.
- The condition of the job keeps a runner from starting for every comment and every workflow that completes, and for a workflow that ran for a branch of a fork. `actions/fix` looks closer: a comment of a bot starts nothing, nor does a workflow that ran for a branch of another repository, a branch without an open pull request of this plugin, or a comment that is `/deps` and nothing else. A workflow that runs on a push to the branch counts like one that runs for the pull request.
- The workflow starts whenever one of the workflows it lists completes, whatever their conclusion, and Claude is not started while a check still runs or when none failed. So the run that looks into a failure is the one the last workflow starts: list every workflow with a required check under `workflow_run`. It is not limited to workflows that failed, because where one workflow can still run after another has failed, the one that failed would start this workflow too early.
- The checks that count are the ones the base branch requires, by a branch protection rule or a ruleset. Where the base branch requires none, all of them count.
- A check that cannot run in the job, because it deploys or needs a secret, is judged from its log alone.
- A workflow started by `workflow_run` or `issue_comment` is always the version on the default branch.
- When Claude prepared nothing, the publish job says so and ends.
- Everything else is as in the workflow that updates: the settings of Claude, the allowed tools, `DEPENDENCY_UPDATER_COPY`, submodules.

What a run does when checks failed, with nobody asking:

| It | When |
|----|------|
| runs the failed jobs again | the failure has nothing to do with the updates (it happens on the base branch too, or it is an error of the infrastructure). Once for a commit. |
| adds a fix | the pull request is an individual one. Twice for a pull request at most. |
| takes the dependency out | the pull request is a group, and the dependency that breaks it is found. It gets a pull request of its own with a fix, and the group is rebuilt without it in the same run. |
| hands the pull request to you | the cause is not found, or the limits above are reached. A comment says what was found, and nothing more is done for that commit until you ask. |

A pull request someone else pushed to is left to that person: nothing is done for its failed checks, and it is never rebuilt. A `/deps` comment on an individual pull request is still followed there, with a commit on top of what is there.

## How it works

### Updating

1. **Plan.** A script runs Renovate on the base branch, reads the pull requests of this plugin, and decides what has to be done: which groups are opened or rebuilt, which are closed because Renovate has nothing left for them, which are only brought up to date with the base branch. A group is rebuilt when its updates changed or it conflicts, and never when someone else pushed to it.
2. **Investigate.** For each group, the release notes of every dependency are read against your code, and the updates are applied in a git worktree, installed, and run through your scripts. When a script fails, the dependency that breaks it is found, by reading the error and by setting updates back.
3. **Take out what cannot be merged as it is.** See below.
4. **Fix.** In each individual pull request, the code is changed so that the scripts pass, for five rounds at most. The change is then reviewed with the `code-review` and `security-review` skills of Claude Code, and what they find is corrected.
5. **Publish.** One script turns the result into commits, branches and pull requests.

### What moves a dependency out of its group

| Reason | When | What is done in its own pull request |
|--------|------|--------------------------------------|
| `failed` | A script of the repository fails, and the dependency is the cause. | The code is changed so that the scripts pass. |
| `implicit` | The repository writes the same version where the update does not reach: in the name of an image, the runtime of a function, `engines`, the matrix of a workflow. Or a dependency that has to move with it, such as Node.js and `@types/node`, is updated alone. | The dependencies that belong together are put into one pull request, and the other places are brought to the same version. |
| `breaking` | The release notes say that something was removed, renamed or behaves differently, **and** the repository uses exactly that. Also when the scripts pass. | The places are changed to fit the new version. |
| `deprecated` | The release notes deprecate an API and name what replaces it, **and** the repository uses that API. | The places are moved to the new API. |
| `improvement` | The release notes add an API, an option or a way of writing that replaces code the repository has, released as stable, **and** the rewrite keeps what the code does. | The places are rewritten to it. |
| `decision` | The repository says not to: a comment next to the declaration, or its instructions, hold the version back. | Nothing. The pull request waits for you, with the reason. |
| `requested` | You asked for it in a comment. | What you asked for. |

Nothing else moves a dependency: not that an update is a major one, not a breaking change in something your code does not use. A dependency nothing is wrong with, and nothing can be written better with, stays where Renovate put it.

Dependencies that need one and the same change share a pull request, also when they left their group for different reasons. When a new version of a library makes a check demand a newer runtime, and the runtime is updated as well, both end in the line that names the runtime: two pull requests would each hold half of that change. That two dependencies change the same lock file does not put them together.

#### An improvement

`improvement` is the one reason nothing is wrong for. The update would pass in its group, and it is taken out so that the rewrite it makes possible is made with it, in a pull request you review: a helper you wrote by hand that the dependency now ships, a call that takes one step where it took three, a format the maintainers moved on from. It is held to more than the other reasons, because it sends a working update to you:

- The code that is rewritten is in the repository today. What you could start to use is not rewritten into anything.
- The maintainers released it as stable: not as an experiment, a preview or behind a flag.
- The rewrite says what the code said before. Nothing that changes behaviour is done for it.

Every place of that kind is rewritten, not only the first ones that were found. When the dependency ships a command that makes the rewrite and it is installed, it may be used, and nothing is fetched for it. When your scripts do not pass with the rewrite, it is taken back, in part or as a whole: the pull request then holds what could be rewritten, or the update alone, and says what was left as it is. It is never opened with failing scripts for an improvement.

Close the pull request without merging to turn the rewrite down. Unlike for the other reasons, that does not turn the version down: the update goes back into its group in the next run, and is not taken out for an improvement again until it is merged.

What does not meet the conditions is recorded as a **suggestion**, on the page of the pull request, and nothing is changed or moved for it: an API you have no code for yet, one that is still experimental, a rewrite that would change behaviour, a change of one line that makes it neither shorter nor safer, one you turned down. How many files a rewrite touches is not among them: a large one is made all the same, in a pull request of its own. Ask for it with a `/deps` comment when you want it.

### An individual pull request

While it is open, updates of that dependency of the same type stay out of their group. Merge it to finish the update. Close it without merging to turn that version down: the next version is tried in the group again. One that was opened for an [improvement](#an-improvement) is the exception: closing it turns the rewrite down, and the update goes back into its group.

Its description says how it came about: why it is a pull request of its own, what was wrong, the cause, what was changed, how that was verified, what the reviews found, and what is left to do. It has two commits, the update and the fix, so that you can read the fix apart from the lock file.

When the scripts still fail after five rounds, the pull request is opened all the same and says so: taking the dependency out is what lets the rest of the group be merged.

It is not moved to newer versions, and not rebuilt when it conflicts with the base branch. Ask for a rebuild with a `/deps` comment: the update is applied again on the base branch, and the fix is made again. Closing it instead turns that version down, or the rewrite when it was opened for an improvement.

### What an update changes

Each pull request says, for every dependency, what the update means for your repository: one line in the description, under one of four labels.

| Label | Meaning |
|-------|---------|
| このリポジトリで変更が必要 | A change the notes name applies to a place in the repository. |
| 破壊的変更あり（このリポジトリでの使用は見つからず） | The notes name changes that break code, and no place they apply to was found. |
| リリースノートを読んでいない | There were no notes to read. |
| 破壊的変更なし | The notes name no such change. |

The description links to a page with the rest: the places in your repository, the changes by version, the suggestions, and links to the notes. The page is an artifact of the pull request, named `更新の詳細`, which GitHub shows on the **Artifacts** tab of the pull request. It stays with the pull request, and a pull request that is rebuilt gets a new version of it at the same address. It holds no script and loads nothing.

Pull request artifacts are a public preview of github.com. Whoever reads a page has to turn on **Pull Request Artifacts** under **Feature preview** in the menu of their account first: without it there is no Artifacts tab, and the link leads to the pull request itself.

The summaries are written by Claude from the release notes, and nobody checks them. They are shown as text, and nothing is decided from them. Release notes are read from github.com only, from the repository Renovate names as the source: the releases, or its changelog. The changelog is the one at the root of the repository, without what it says under the name of another package. When that tells nothing of the versions, it is the one in the directory that has the name of the package (`packages/<name>`, `packages/<name>/<name>`, `pkgs/<name>`, `third_party/packages/<name>` or `<name>`, with the name without its scope), where a repository that holds several packages keeps one for each. Long notes are cut: the first release of a major version is given the most room, and where a link leads and who is thanked is left out of all of them, so that a long list of changes is read to its end. Packages that are released together, such as a framework and its plugins, have the same notes, and these are read once for all of them.

### Files under `.github/`

A workflow decides what runs with the secrets of your repository, and it runs as soon as its branch is pushed. So a file under `.github/` is only ever changed in the versions its updates move: the version of an action, the commit it is pinned to, a `node-version` or the image of a runner. The publish job checks the commit before it pushes, and refuses anything else. An action is only moved to a commit that a tag or a branch of its own repository points to.

It follows that a dependency whose update only passes with another change to a workflow, such as a new input of an action, cannot be fixed by the plugin. It is opened as an individual pull request with the update alone, and waits for you.

Claude has to be allowed to edit those files. An organization can keep Claude Code from editing files under `.github/`, and then the pull request that holds such an update is given up, and the report of the run says why.

### Files Claude Code does not edit

Claude Code has [protected paths](https://code.claude.com/docs/en/permission-modes#protected-paths): files that Claude may only write to when someone approves it, which nobody does in a workflow. Some of them are files Renovate updates:

- `.mcp.json`, and what is under `.claude/`
- `.devcontainer.json`, and what is under `.devcontainer/`
- `.pre-commit-config.yaml`
- `.bazelversion`
- `gradle-wrapper.properties` and `maven-wrapper.properties`, and what is under `.mvn/`
- `.gitmodules`

An update in such a file could not be applied, and would take its whole group with it. So the plugin tells Renovate to leave the dependencies of every protected file alone. The report of a run lists them as skipped. A version that is also stated in one of these files, such as the one of Node.js in `.devcontainer/devcontainer.json`, is then a place its update does not reach, which is a reason to move it to a pull request of its own.

Update these files yourself, or let Renovate do it in a run of its own, on another branch prefix.

The same holds for a file that is a symbolic link, such as a `compose.yml` that points into a submodule. Claude Code does not write through a link, and what it points to may belong to another repository. Renovate does not read such a file on GitHub either, so the plugin tells it to leave them alone here too, and the report lists their dependencies as skipped. Update them where the file really is.

An update that turns out not to be applicable during a run, for a reason the plugin did not foresee, is taken out of its group, and its own pull request is given up. The group is opened without it, and the report names the dependency and the file.

### What merges on its own

A pull request merges on its own only when all of these hold:

1. Your Renovate configuration sets `automerge` for **every** update in it.
2. It holds nothing but its updates. The publish job reads that from the commit: lock files, and versions in the files the updates are declared in.
3. It is not unresolved, and not one that waits for a decision.

So a pull request with a fix never merges on its own, and neither does one a fix was pushed to later or one that was handed to you. Pass `--no-automerge` to `publish.ts`, or `automerge: false` to `actions/publish`, to have every pull request of a run wait.

Merging on its own uses the auto-merge of GitHub, so it needs that setting turned on for the repository and a branch protection rule with required checks. Without them the pull requests stay open.

### What is guarded, and what is not

The token that can write exists in the publish job only, and that job runs no code of your repository or of its dependencies. It does not take the data of the prepare job at its word either:

- A file under `.github/` is only changed as [above](#files-under-github).
- A branch has to be under the `branchPrefix` of your Renovate configuration, and is only replaced when this plugin pushed what is on it.
- Whether a pull request merges on its own is read from its commit.
- Which pull request a fix is about is what the event says that started the workflow: `actions/publish` reads it there. Data of a fix can act on that pull request, and open individual pull requests for updates that pull request holds on GitHub, and nothing else.
- A page is written by the publish job, from the template of this plugin. The data gives the words it shows, each as text, and never its HTML.
- A run is refused when the files under `.github/` of the base branch changed since it began.

So a dependency that was released with harmful code cannot take the token, push to a branch of its choice, change a workflow, or have a change to your code merged unread.

What it can do, and what you should know before you turn this on:

- **It can write what the prepare job prepares.** The fix of an individual pull request, the words of a description, of a comment or of a page, which pull request is closed. A pull request with a fix does not merge on its own, so that stops at your review.
- **It can have an update of versions merged that your configuration did not allow to merge on its own.** Whether merging is wanted, and which updates a pull request holds, is the word of the data. What can change that way is versions and lock files.
- **A release with harmful code can reach your default branch in a group that merges on its own.** That is the same as with Renovate alone.
- The content of a lock file is not read.
- An individual pull request can change files outside `.github/` that your checks run, such as the scripts of a `package.json`. They wait for your review.
- The agent that reads the release notes cannot run commands, but it can write files. It is told to write its summaries only. What it writes elsewhere is refused in a group, and waits for your review in an individual pull request.
- Release notes can sway what Claude concludes. Notes that make an update look harmless leave it in its group, which is where it would be without the investigation.

What helps: `minimumReleaseAge` in your Renovate configuration, which keeps a release out until others have had time to notice, a required review, and `--no-automerge`.

## Notes

- The plugin needs Node.js 24.22.3 or later, or 26.13.1 or later, which is what the version of Renovate it runs requires, and the [GitHub CLI](https://cli.github.com/) (`gh`), authenticated with access to the repository. Renovate is fetched with `npx` on each run, which downloads about 350 MB the first time.
- Do not let the Renovate app open pull requests for the same repository. It treats branches under its prefix that it did not push as abandoned. Uninstall it for the repository, and keep the configuration file. A run of Renovate that you configure yourself can go on beside the plugin when it uses another branch prefix.
- Without the app there is no Dependency Dashboard, and no pull requests raised by vulnerability alerts. An update your configuration holds back for approval on the dashboard is never opened. Lock file maintenance is not done.
- The grouping, titles, labels and auto-merge setting are read from messages Renovate logs, which it does not promise to keep. The plugin runs the latest version of Renovate. When a new version changes those messages, the plugin fails instead of deciding there is nothing to update. Set `DEPENDENCY_UPDATER_RENOVATE_VERSION` to a version to keep to one that is known to work.
- Every run installs the dependencies and runs your scripts once for each group, one after the other by default. That takes time and disk space where there are many groups.
- A group that is rebuilt is investigated again. The summaries of the run before are not kept.
- What a fix changed later is in the description and in a comment of the pull request. The page stays as it was when the pull request was opened or last rebuilt by an update run.
- The branches start with the `branchPrefix` of your Renovate configuration, `renovate/` by default. When a preset sets it, where the publish script cannot read it, pass `--branch-prefix` to `publish.ts`, or `branch-prefix` to `actions/publish`.
- Commits are made without running git hooks, because they are built in a temporary worktree where the tools a hook calls are not installed.
- All work happens in git worktrees under `.claude/worktrees/`. Your working tree and your current branch are not touched.

### Coming from the version before

Pull requests the earlier version of this plugin opened are not recognised by this one, and they keep the names of their branches taken. Merge them, or close them and delete their branches, before the first run.

A workflow that uploaded the pages as artifacts of its run no longer has to: `actions/publish` publishes them. Remove its `page` job, the step that used `actions/pages`, which is gone, and the `pages` output of the prepare job, and set `needs` of the publish job back to `prepare`.

## Disabling

```
/plugin disable dependency-updater@praha-claude-marketplace
```
