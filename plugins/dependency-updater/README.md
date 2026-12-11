# dependency-updater

A Claude Code plugin that updates dependencies in batches. It opens one pull request for each group of updates your [Renovate](https://docs.renovatebot.com/) configuration defines.

Before a pull request is opened, its updates are tried: they are installed, the scripts of your repository are run with them, and the release notes of every dependency are read against your code. A dependency that needs more than a new version, because it breaks a script or because its notes announce a change your code would have to follow, is moved to a pull request of its own, and the change to your code is made there for you to review. The rest of the group is opened without it, and can merge on its own.

The same look leaves a summary of each update behind: a line in the description of its pull request, and a page with the rest, so that you can tell what a group holds without opening the release notes of every dependency.

Once a pull request is open, it can be changed with a comment: `/deps`, followed by what to do.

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

`--dry-run` builds the commits and writes the description of each pull request next to the data, without changing anything. Run by hand, the pull requests are opened by your own account, and carry no link to a page.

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
| Pull requests | Read and write | opening, updating and closing the pull requests, and commenting |
| Workflows | Read and write | updating actions in workflow files |
| Actions | Read and write | running failed jobs again |

These links open the form to create the App with those permissions filled in and its webhook turned off. Give it a name, check that the four permissions are set as in the table, create it, generate a private key on its page, and install it on the repository:

- For your own account: <https://github.com/settings/apps/new?url=https%3A%2F%2Fgithub.com%2Fpraha-inc%2Fclaude-marketplace&webhook_active=false&public=false&contents=write&pull_requests=write&workflows=write&actions=write>
- For an organization, with its name in place of `ORGANIZATION`: `https://github.com/organizations/ORGANIZATION/settings/apps/new?url=https%3A%2F%2Fgithub.com%2Fpraha-inc%2Fclaude-marketplace&webhook_active=false&public=false&contents=write&pull_requests=write&workflows=write&actions=write`

One App of an organization serves all of its repositories: install it on each, and store its ID and key as a variable and a secret of the organization, so that nobody has to handle the key for a single repository.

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
    outputs:
      pages: ${{ steps.pages.outputs.names }}
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        with:
          fetch-depth: 0

      # The plugin. Pin `ref` to a commit you have read.
      - name: Checkout the plugin
        uses: actions/checkout@v6
        with:
          repository: praha-inc/claude-marketplace
          path: .claude-marketplace
          sparse-checkout: plugins/dependency-updater

      - name: Setup Node.js
        uses: actions/setup-node@v6
        with:
          node-version: 24

      # Add the package manager of the project here, such as pnpm/action-setup, and
      # whatever its scripts need to run, such as a database.

      # The review of a fix compares with origin/HEAD, which actions/checkout does not create.
      - name: Point origin/HEAD at the base branch
        env:
          BASE_BRANCH: ${{ github.event.repository.default_branch }}
        run: git symbolic-ref refs/remotes/origin/HEAD "refs/remotes/origin/${BASE_BRANCH}"

      - name: Prepare
        uses: anthropics/claude-code-action@v1
        env:
          GH_TOKEN: ${{ github.token }}
          # The session ends with its turn, so nothing may be left running in the background.
          CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: 1
          # Longer than the scripts of the repository take. Without them a command is stopped after two minutes.
          BASH_DEFAULT_TIMEOUT_MS: 900000
          BASH_MAX_TIMEOUT_MS: 900000
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          github_token: ${{ github.token }}
          prompt: Update the dependencies of ${{ github.repository }} with the dependency-updater:update skill.
          claude_args: |
            --plugin-dir "${{ github.workspace }}/.claude-marketplace/plugins/dependency-updater"
            --allowedTools "Skill,Agent,Read,Write,Edit,Glob,Grep,Bash(node:*),Bash(git:*),Bash(pnpm:*)"
            --disallowedTools "Read(//proc/**),Workflow,ScheduleWakeup,CronCreate"

      # Which pull requests of the run have a page that says what their updates change.
      - name: List the pages
        id: pages
        run: node .claude-marketplace/plugins/dependency-updater/scripts/pages.ts

      - name: Upload the data
        uses: actions/upload-artifact@v4
        with:
          name: dependency-updater
          path: .claude/deps
          include-hidden-files: true

  # A job for each page: an artifact that opens in the browser holds a single file.
  page:
    name: Page
    needs: prepare
    if: ${{ needs.prepare.outputs.pages != '' && needs.prepare.outputs.pages != '[]' }}
    strategy:
      fail-fast: false
      matrix:
        name: ${{ fromJSON(needs.prepare.outputs.pages) }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions: {}
    steps:
      - name: Download the data
        uses: actions/download-artifact@v4
        with:
          name: dependency-updater
          path: data

      - name: Upload the page
        uses: actions/upload-artifact@v7
        with:
          path: data/${{ matrix.name }}/dependency-updates-${{ matrix.name }}.html
          archive: false
          overwrite: true

  publish:
    name: Publish
    needs: [prepare, page]
    # Also when no page was written, or when uploading one failed: the pull requests are then opened without a link.
    if: ${{ !cancelled() && needs.prepare.result == 'success' }}
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
      # To list the artifacts of the run, which the pages are.
      actions: read
    steps:
      - name: Create a token of the GitHub App
        id: app-token
        uses: actions/create-github-app-token@v2
        with:
          app-id: ${{ vars.DEPENDENCY_UPDATER_APP_ID }}
          private-key: ${{ secrets.DEPENDENCY_UPDATER_PRIVATE_KEY }}

      - name: Checkout
        uses: actions/checkout@v6
        with:
          token: ${{ steps.app-token.outputs.token }}
          fetch-depth: 0

      # The script that publishes. Pin `ref` to the same commit as above.
      - name: Checkout the plugin
        uses: actions/checkout@v6
        with:
          repository: praha-inc/claude-marketplace
          path: .claude-marketplace
          sparse-checkout: plugins/dependency-updater

      - name: Setup Node.js
        uses: actions/setup-node@v6
        with:
          node-version: 24

      - name: Download the data
        uses: actions/download-artifact@v4
        with:
          name: dependency-updater
          path: .claude/deps

      # The pages the jobs above uploaded, which publish.ts links each pull request to.
      - name: List the artifacts of the run
        env:
          GH_TOKEN: ${{ github.token }}
        run: gh api "repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/artifacts" --paginate --slurp > "${RUNNER_TEMP}/artifacts.json"

      - name: Publish
        env:
          GH_TOKEN: ${{ steps.app-token.outputs.token }}
          APP_SLUG: ${{ steps.app-token.outputs.app-slug }}
        run: |
          id="$(gh api "/users/${APP_SLUG}[bot]" --jq .id)"
          git config user.name "${APP_SLUG}[bot]"
          git config user.email "${id}+${APP_SLUG}[bot]@users.noreply.github.com"
          node .claude-marketplace/plugins/dependency-updater/scripts/publish.ts --artifacts "${RUNNER_TEMP}/artifacts.json"
```

- `claude_code_oauth_token` can be used in place of `anthropic_api_key`.
- No model is named, so the action runs its default one. Add `--model` to `claude_args` to choose another.
- `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` keeps Claude Code from moving a command or an agent to the background. In a job, the session is over when Claude ends its turn, and what still runs in the background then never reports.
- `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS` have to be longer than your scripts take. Without them, a command inside an agent is stopped after 120 seconds.
- The plugin is loaded from the checkout, with `--plugin-dir`, so that Claude and the publish job run the same scripts. `sparse-checkout` leaves the other plugins of the marketplace out of the job.
- The allowed tools are what the skill needs: `node` to run the scripts of the plugin, `git` for the worktrees, `Agent` for the agents that read and run, and the package manager as a whole, because the dependencies are installed and your scripts are run. Replace `Bash(pnpm:*)` with yours, and add what your scripts are started with when it is something else.
- `--disallowedTools` names `Read(//proc/**)`, which keeps Claude from reading the environment of a process, where the token of the step is, and the tools that put work off until later (`Workflow`, `ScheduleWakeup`, `CronCreate`). Nothing is later in a job: what is not finished when Claude ends its turn is not published, and the publish job says so with a warning.
- Renovate looks up releases on github.com with the token of the job (`GH_TOKEN`), which it needs for GitHub Actions and for presets it loads from a repository, and the release notes are read with the same token. For a private registry, pass Renovate its credentials through the environment, for example `RENOVATE_HOST_RULES`.
- Both checkouts fetch the whole history, because the commits are built on the commit the run began on.
- If your scripts read a file that git ignores, such as an `.env` that a step of the job writes, name it in the environment variable `DEPENDENCY_UPDATER_COPY` of the step that runs Claude, as a path from the root of the repository, one on a line. The scripts run in git worktrees, which only hold what is committed, and each worktree gets a copy of the file. The code of the updated dependencies runs next to the copy and can read it, so do not name a file that holds a secret.
- If your scripts read a submodule, check it out in the prepare job. A worktree gets the submodules the checkout has, cloned from the checkout.
- The `page` jobs upload the pages of [What an update changes](#what-an-update-changes): one for each pull request. `archive: false` is what lets a link open a page in the browser instead of downloading an archive. It needs `actions/upload-artifact` v7 or later, takes one file, and names the artifact after it, which is why each page has a job of its own. The job checks nothing out and has no permissions. The publish job then lists the artifacts of the run, and `--artifacts` has each pull request link to the artifact that carries the name of its page. Leave the `page` job, the step that lists the artifacts and the option out, and set `needs` of the publish job back to `prepare`, and the pull requests carry their one line for each update and no link.
- The publish job runs when a page could not be uploaded, too: a pull request is not kept back for its page.
- For another base branch than the default one, add `--base <branch>` to the prompt and to `publish.ts`, and point `origin/HEAD` at that branch.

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
concurrency:
  group: dependency-updater-fix-${{ github.event.issue.number || github.event.workflow_run.pull_requests[0].number || github.event.workflow_run.head_branch }}
  cancel-in-progress: false

env:
  # The pull request the run is about: the one that was commented on, or the branch whose checks completed.
  PULL_REQUEST: ${{ github.event.issue.number || github.event.workflow_run.head_branch }}

jobs:
  prepare:
    name: Prepare
    # The checks of a pull request from this repository, on a branch of this plugin
    # (`renovate/` is the `branchPrefix` of the Renovate configuration), whatever their
    # conclusion. Or a comment on a pull request that starts with `/deps`, by a person.
    if: >-
      (github.event_name == 'workflow_run' &&
        github.event.workflow_run.event == 'pull_request' &&
        github.event.workflow_run.head_repository.full_name == github.repository &&
        startsWith(github.event.workflow_run.head_branch, 'renovate/')) ||
      (github.event_name == 'issue_comment' &&
        github.event.issue.pull_request &&
        startsWith(github.event.comment.body, '/deps') &&
        github.event.comment.user.type != 'Bot')
    runs-on: ubuntu-latest
    timeout-minutes: 120
    permissions:
      contents: read
      pull-requests: read
      actions: read
      checks: read
      statuses: read
    env:
      GH_TOKEN: ${{ github.token }}
      # The comment as it was written. The scripts read it here, and it is never put into a command.
      DEPENDENCY_UPDATER_COMMENT: ${{ github.event.comment.body }}
    outputs:
      publish: ${{ steps.data.outputs.found }}
    steps:
      - name: Checkout
        uses: actions/checkout@v6
        with:
          fetch-depth: 0

      # The plugin. Pin `ref` to a commit you have read.
      - name: Checkout the plugin
        uses: actions/checkout@v6
        with:
          repository: praha-inc/claude-marketplace
          path: .claude-marketplace
          sparse-checkout: plugins/dependency-updater

      - name: Setup Node.js
        uses: actions/setup-node@v6
        with:
          node-version: 24

      # Add the package manager of the project here, and whatever its checks need to run.

      # Decides whether there is anything to do, and writes no file. Claude is not started
      # when there is not: a check still runs, none failed, or the comment is no instruction.
      - name: Read the state
        id: state
        run: node .claude-marketplace/plugins/dependency-updater/scripts/state.ts "${PULL_REQUEST}" --check

      - name: Point origin/HEAD at the base branch
        if: steps.state.outputs.run == 'true'
        env:
          BASE_BRANCH: ${{ github.event.repository.default_branch }}
        run: git symbolic-ref refs/remotes/origin/HEAD "refs/remotes/origin/${BASE_BRANCH}"

      - name: Prepare
        if: steps.state.outputs.run == 'true'
        uses: anthropics/claude-code-action@v1
        env:
          CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: 1
          BASH_DEFAULT_TIMEOUT_MS: 900000
          BASH_MAX_TIMEOUT_MS: 900000
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          github_token: ${{ github.token }}
          # The checks that completed were started by the App that pushed the branch.
          allowed_bots: your-app-slug
          # The App opened the pull request, and the action would otherwise refuse to run
          # node and the package manager for a comment on it.
          restrict_untrusted_prs: false
          prompt: |
            A dependency update pull request of ${{ github.repository }} needs work. Deal with it with the dependency-updater:fix skill.
            Its arguments: ${{ env.PULL_REQUEST }}
          claude_args: |
            --permission-mode auto
            --plugin-dir "${{ github.workspace }}/.claude-marketplace/plugins/dependency-updater"
            --allowedTools "Skill,Agent,Read,Write,Edit,Glob,Grep,Bash(node:*),Bash(git:*),Bash(pnpm:*)"
            --disallowedTools "Read(//proc/**),Workflow,ScheduleWakeup,CronCreate"

      - name: Look for data to publish
        id: data
        if: steps.state.outputs.run == 'true'
        run: |
          if [ -f .claude/deps/run.json ]; then
            echo "found=true" >> "${GITHUB_OUTPUT}"
          fi

      - name: Upload the data
        if: steps.data.outputs.found == 'true'
        uses: actions/upload-artifact@v4
        with:
          name: dependency-updater
          path: .claude/deps
          include-hidden-files: true

  publish:
    name: Publish
    needs: prepare
    if: needs.prepare.outputs.publish == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
    steps:
      - name: Create a token of the GitHub App
        id: app-token
        uses: actions/create-github-app-token@v2
        with:
          app-id: ${{ vars.DEPENDENCY_UPDATER_APP_ID }}
          private-key: ${{ secrets.DEPENDENCY_UPDATER_PRIVATE_KEY }}

      - name: Checkout
        uses: actions/checkout@v6
        with:
          token: ${{ steps.app-token.outputs.token }}
          fetch-depth: 0

      # The script that publishes. Pin `ref` to the same commit as above.
      - name: Checkout the plugin
        uses: actions/checkout@v6
        with:
          repository: praha-inc/claude-marketplace
          path: .claude-marketplace
          sparse-checkout: plugins/dependency-updater

      - name: Setup Node.js
        uses: actions/setup-node@v6
        with:
          node-version: 24

      - name: Download the data
        uses: actions/download-artifact@v4
        with:
          name: dependency-updater
          path: .claude/deps

      # Which pull request the run is about is what the event says, not what the data says.
      - name: Publish
        env:
          GH_TOKEN: ${{ steps.app-token.outputs.token }}
          APP_SLUG: ${{ steps.app-token.outputs.app-slug }}
        run: |
          id="$(gh api "/users/${APP_SLUG}[bot]" --jq .id)"
          git config user.name "${APP_SLUG}[bot]"
          git config user.email "${id}+${APP_SLUG}[bot]@users.noreply.github.com"
          node .claude-marketplace/plugins/dependency-updater/scripts/publish.ts --pull-request "${PULL_REQUEST}"
```

- `allowed_bots` names your App, with its slug in place of `your-app-slug`. The checks that completed were started by the App that pushed the branch, and the action does not run for a bot it was not told about.
- `--permission-mode auto` is given because the action leaves it out once `allowed_bots` is set, and Claude could then not write to `.claude/deps`.
- `restrict_untrusted_prs: false` is needed for the comments. The App opened the pull request, and for a comment on a pull request a bot opened, the action refuses to run `node` and the package manager, which is the first thing the skill does. It is safe to turn off here because the job holds a token that can only read, and runs the same code without that limit when checks complete.
- The step that reads the state decides whether Claude is started, and writes nothing. The skill reads the state again when it starts, and prepares its data then: for a comment, the action replaces `.claude/` with the one of the base branch before Claude starts, so nothing a step put there earlier would be left.
- The condition of the job only looks at whether a comment starts with `/deps`. That a space and an instruction follow is checked by the step that reads the state.
- The workflow starts whenever one of the workflows it lists completes, whatever their conclusion, and Claude is not started while a check still runs or when none failed. So the run that looks into a failure is the one the last workflow starts: list every workflow with a required check under `workflow_run`. It is not limited to workflows that failed, because where one workflow can still run after another has failed, the one that failed would start this workflow too early.
- The checks that count are the ones the base branch requires, by a branch protection rule or a ruleset. Where the base branch requires none, all of them count.
- A check that cannot run in the job, because it deploys or needs a secret, is judged from its log alone.
- A workflow started by `workflow_run` or `issue_comment` is always the version on the default branch.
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
| `decision` | The repository says not to: a comment next to the declaration, or its instructions, hold the version back. | Nothing. The pull request waits for you, with the reason. |
| `requested` | You asked for it in a comment. | What you asked for. |

Nothing else moves a dependency: not that an update is a major one, not a breaking change in something your code does not use. A dependency nothing is wrong with stays where Renovate put it.

When the release notes show an API that would improve code you have, nothing is changed and nothing is moved. It is recorded as a **suggestion**, on the page of the pull request. Ask for it with a `/deps` comment when you want it.

### An individual pull request

While it is open, updates of that dependency of the same type stay out of their group. Merge it to finish the update. Close it without merging to turn that version down: the next version is tried in the group again.

Its description says how it came about: why it is a pull request of its own, what was wrong, the cause, what was changed, how that was verified, what the reviews found, and what is left to do. It has two commits, the update and the fix, so that you can read the fix apart from the lock file.

When the scripts still fail after five rounds, the pull request is opened all the same and says so: taking the dependency out is what lets the rest of the group be merged.

It is not moved to newer versions, and not rebuilt when it conflicts with the base branch. Ask for a rebuild with a `/deps` comment: the update is applied again on the base branch, and the fix is made again. Closing it instead turns that version down.

### What an update changes

Each pull request says, for every dependency, what the update means for your repository: one line in the description, under one of four labels.

| Label | Meaning |
|-------|---------|
| Needs a change here | A change the notes name applies to a place in the repository. |
| Breaking changes, none found in use here | The notes name changes that break code, and no place they apply to was found. |
| No release notes read | There were no notes to read. |
| No breaking change | The notes name no such change. |

The description links to a page with the rest: the places in your repository, the changes by version, the suggestions, and links to the notes. The page is an artifact of the workflow run, so it opens for anyone who can read the repository and is signed in, for as long as the artifacts of the run are kept (90 days by default). It holds no script and loads nothing.

The summaries are written by Claude from the release notes, and nobody checks them. They are shown as text, and nothing is decided from them. Release notes are read from github.com only, from the repository Renovate names as the source: the releases, or the changelog at its root.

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

### What merges on its own

A pull request merges on its own only when all of these hold:

1. Your Renovate configuration sets `automerge` for **every** update in it.
2. It holds nothing but its updates. The publish job reads that from the commit: lock files, and versions in the files the updates are declared in.
3. It is not unresolved, and not one that waits for a decision.

So a pull request with a fix never merges on its own, and neither does one a fix was pushed to later or one that was handed to you. Pass `--no-automerge` to `publish.ts` to have every pull request of a run wait.

Merging on its own uses the auto-merge of GitHub, so it needs that setting turned on for the repository and a branch protection rule with required checks. Without them the pull requests stay open.

### What is guarded, and what is not

The token that can write exists in the publish job only, and that job runs no code of your repository or of its dependencies. It does not take the data of the prepare job at its word either:

- A file under `.github/` is only changed as [above](#files-under-github).
- A branch has to be under the `branchPrefix` of your Renovate configuration, and is only replaced when this plugin pushed what is on it.
- Whether a pull request merges on its own is read from its commit.
- Which pull request a fix is about is what the workflow says, with `--pull-request`. Data of a fix can act on that pull request, and open individual pull requests for updates that pull request holds on GitHub, and nothing else.
- The address of a page is built from the numbers of the run and of the artifact, for this repository.
- A run is refused when the files under `.github/` of the base branch changed since it began.

So a dependency that was released with harmful code cannot take the token, push to a branch of its choice, change a workflow, or have a change to your code merged unread.

What it can do, and what you should know before you turn this on:

- **It can write what the prepare job prepares.** The fix of an individual pull request, the words of a description or a comment, the page, which pull request is closed. A pull request with a fix does not merge on its own, so that stops at your review.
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
- What a fix changed later is in the description and in a comment of the pull request. The page stays as it was when the pull request was opened.
- The branches start with the `branchPrefix` of your Renovate configuration, `renovate/` by default. When a preset sets it, where the publish script cannot read it, pass `--branch-prefix` to `publish.ts`.
- Commits are made without running git hooks, because they are built in a temporary worktree where the tools a hook calls are not installed.
- All work happens in git worktrees under `.claude/worktrees/`. Your working tree and your current branch are not touched.

### Coming from the version before

Pull requests the earlier version of this plugin opened are not recognised by this one, and they keep the names of their branches taken. Merge them, or close them and delete their branches, before the first run.

## Disabling

```
/plugin disable dependency-updater@praha-claude-marketplace
```
