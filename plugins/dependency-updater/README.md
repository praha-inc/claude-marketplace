# dependency-updater

A Claude Code plugin that updates dependencies in batches. It opens one pull request for each group of updates your [Renovate](https://docs.renovatebot.com/) configuration defines, and when a group fails its checks, it moves the dependency that broke them to a pull request of its own and fixes it there, so that the rest of the group still gets merged.

Before an update goes into its group, it is looked at for what the checks do not show: a version the repository also states in a place Renovate does not move, or a change between the two versions, going by the release notes, that the code of your repository would have to follow. One that should not be merged as it is gets a pull request of its own, where the change to your code is made for you to review, or where it waits for you to decide: see [An update that is held back](#an-update-that-is-held-back).

The same look leaves a summary of each update behind: a line in the description of its pull request, and a page with the rest, so that you can tell what a group holds without opening the release notes of every dependency. See [What an update changes](#what-an-update-changes).

Renovate is used to find the updates and to read your configuration, but not to open pull requests: it runs locally, as a command, and changes nothing. That is what lets a group lose one dependency without a change to the configuration.

## Installation

```
/plugin marketplace add praha-inc/claude-marketplace
/plugin install dependency-updater@praha-claude-marketplace
```

## Usage

Open or refresh the pull requests of all groups:

```
/dependency-updater:update
```

Deal with a pull request of this plugin whose checks failed:

```
/dependency-updater:fix 123
```

Claude also uses the skills on its own when you ask it to update the dependencies or to look into a failing dependency update. Running a skill pushes branches and opens pull requests without asking again.

The plugin only takes a pull request for its own when the account that runs it opened it: see [Whose pull requests](#whose-pull-requests). Pull requests you open this way are yours, and the ones a workflow opens as a GitHub App are the App's. Each leaves the other's alone.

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

### In GitHub Actions

Two workflows run the two skills: one on a schedule, and one whenever the checks of a pull request of this plugin complete. Each has two jobs:

- **Prepare** has a token that can only read. A script of this plugin starts the session: it runs Renovate and works out what has to be done. Then Claude does the rest, when there is any. What should happen is written, as patches and a list of actions, to a directory that is passed on as an artifact.
- **Publish** runs one script of this plugin, with a token that can write. It runs neither Claude nor any code of your repository or its dependencies.

The split is there because fixing an update means running a dependency that was released days ago, and that must not happen next to a token that can change your workflows. The publish job does not take the prepared session at its word either: see [What merges on its own](#what-merges-on-its-own).

#### The GitHub App

The pull requests are opened by a GitHub App of your own. The token of GitHub Actions cannot do it: it may not change workflow files, which an update of an action does, and the pull requests it opens do not start your checks.

Create a GitHub App with these repository permissions, install it on the repository, and store its ID in the variable `DEPENDENCY_UPDATER_APP_ID` and a private key in the secret `DEPENDENCY_UPDATER_PRIVATE_KEY`:

| Permission | Access | For |
|------------|--------|-----|
| Contents | Read and write | pushing the branches |
| Pull requests | Read and write | opening, updating and closing the pull requests |
| Workflows | Read and write | updating actions in workflow files |
| Actions | Read and write | running failed jobs again, and starting the update workflow |

These links open the form to create the App with those permissions filled in and its webhook turned off. Give it a name, check that the four permissions are set as in the table, create it, generate a private key on its page, and install it on the repository:

- For your own account: <https://github.com/settings/apps/new?url=https%3A%2F%2Fgithub.com%2Fpraha-inc%2Fclaude-marketplace&webhook_active=false&public=false&contents=write&pull_requests=write&workflows=write&actions=write>
- For an organization, with its name in place of `ORGANIZATION`: `https://github.com/organizations/ORGANIZATION/settings/apps/new?url=https%3A%2F%2Fgithub.com%2Fpraha-inc%2Fclaude-marketplace&webhook_active=false&public=false&contents=write&pull_requests=write&workflows=write&actions=write`

One App of an organization serves all of its repositories: install it on each, and store its ID and key as a variable and a secret of the organization, so that nobody has to handle the key for a single repository.

#### Updating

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
    timeout-minutes: 60
    permissions:
      contents: read
      pull-requests: read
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

      # Add the package manager of the project here, such as pnpm/action-setup.
      # Its lock file is updated with it, without installing anything.

      # Runs Renovate and decides what to do. Claude is not running yet.
      - name: Plan
        id: plan
        env:
          GH_TOKEN: ${{ github.token }}
          # The account that opens the pull requests: the App, with its slug.
          DEPENDENCY_UPDATER_AUTHOR: your-app-slug[bot]
        run: node .claude-marketplace/plugins/dependency-updater/scripts/plan.ts --output "${RUNNER_TEMP}/dependency-updater"

      - name: Prepare
        if: steps.plan.outputs.pending != '0'
        uses: anthropics/claude-code-action@v1
        env:
          GH_TOKEN: ${{ github.token }}
          # The session ends with its turn, so nothing may be left running in the background.
          CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: 1
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          github_token: ${{ github.token }}
          # The workflow that fixes starts this one, as the App.
          allowed_bots: your-app-slug
          prompt: |
            Update the dependencies of ${{ github.repository }} with the dependency-updater:update skill.
            Its arguments: --session ${{ runner.temp }}/dependency-updater
          claude_args: |
            --plugin-dir "${{ github.workspace }}/.claude-marketplace/plugins/dependency-updater"
            --add-dir "${{ runner.temp }}/dependency-updater"
            --allowedTools "Skill,Agent,Read,Write,Edit,Glob,Grep,Bash(node:*),Bash(pnpm install --lockfile-only:*),Bash(pnpm update --no-save --lockfile-only:*)"
            --disallowedTools "Read(//proc/**)"

      - name: Upload the session
        uses: actions/upload-artifact@v4
        with:
          name: dependency-updater
          path: ${{ runner.temp }}/dependency-updater

  # Which pull requests of the session get a page that says what their updates change.
  pages:
    name: Pages
    needs: prepare
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
    outputs:
      actions: ${{ steps.list.outputs.actions }}
    steps:
      # The script that writes the page. Pin `ref` to the same commit as above.
      - name: Checkout the plugin
        uses: actions/checkout@v6
        with:
          repository: praha-inc/claude-marketplace
          sparse-checkout: plugins/dependency-updater

      - name: Setup Node.js
        uses: actions/setup-node@v6
        with:
          node-version: 24

      - name: Download the session
        uses: actions/download-artifact@v4
        with:
          name: dependency-updater
          path: ${{ runner.temp }}/dependency-updater

      - name: List the pages
        id: list
        run: node plugins/dependency-updater/scripts/report.ts "${RUNNER_TEMP}/dependency-updater" --list

  # A job for each page: an artifact that opens in the browser holds a single file.
  page:
    name: Page
    needs: pages
    if: ${{ needs.pages.outputs.actions != '[]' }}
    strategy:
      fail-fast: false
      matrix:
        action: ${{ fromJSON(needs.pages.outputs.actions) }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
    steps:
      # The script that writes the page. Pin `ref` to the same commit as above.
      - name: Checkout the plugin
        uses: actions/checkout@v6
        with:
          repository: praha-inc/claude-marketplace
          sparse-checkout: plugins/dependency-updater

      - name: Setup Node.js
        uses: actions/setup-node@v6
        with:
          node-version: 24

      - name: Download the session
        uses: actions/download-artifact@v4
        with:
          name: dependency-updater
          path: ${{ runner.temp }}/dependency-updater

      - name: Write the page
        id: page
        env:
          ACTION: ${{ matrix.action }}
        run: node plugins/dependency-updater/scripts/report.ts "${RUNNER_TEMP}/dependency-updater" --action "${ACTION}" --output "${RUNNER_TEMP}/pages"

      - name: Upload the page
        uses: actions/upload-artifact@v7
        with:
          path: ${{ steps.page.outputs.file }}
          archive: false
          overwrite: true

  publish:
    name: Publish
    needs: [prepare, pages, page]
    # Also when no page was written, or when writing one failed: the pull requests are then opened without a link.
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

      - name: Download the session
        uses: actions/download-artifact@v4
        with:
          name: dependency-updater
          path: ${{ runner.temp }}/dependency-updater

      # The pages the jobs above uploaded, which publish.ts links each pull request to.
      # Also when one of them failed: the pull requests of the others keep their links.
      - name: List the artifacts of the run
        if: ${{ needs.page.result == 'success' || needs.page.result == 'failure' }}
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
          node .claude-marketplace/plugins/dependency-updater/scripts/publish.ts "${RUNNER_TEMP}/dependency-updater" --reports "${RUNNER_TEMP}/artifacts.json"
```

- `claude_code_oauth_token` can be used in place of `anthropic_api_key`.
- `DEPENDENCY_UPDATER_AUTHOR` names the account whose pull requests are the plugin's own: your App, as `your-app-slug[bot]`. The prepare job needs to be told, because it reads with the token of GitHub Actions and not with the one of the App. See [Whose pull requests](#whose-pull-requests).
- `allowed_bots` names your App, with its slug in place of `your-app-slug`. The workflow that fixes starts this one with the token of the App, and the action does not run for a bot it was not told about. With `allowed_bots` set, the action does not let Claude run a command the allowed tools do not cover.
- The plan is made in a step of its own, so that Claude is only started when an update is left to apply.
- `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` keeps Claude Code from moving a command or an agent to the background. In a job, the session is over when Claude ends its turn, and what still runs in the background then never reports: an action that waited for it is left unprepared, which fails the publish job.
- The plugin is loaded from the checkout, with `--plugin-dir`, so that the step that plans and Claude run the same scripts. `--add-dir` lets Claude work in the directory of the session, which is outside the checkout. `sparse-checkout` leaves the other plugins of the marketplace out of the job.
- The allowed tools are what the skill needs: `node` to run the plugin's scripts, `Agent` to have the updates reviewed and the ones that are held back prepared at the same time, `Read` without a path because the directory of the session is outside the checkout, `Write` and `Edit` to change the files, and the commands of your package manager that update the lock file without installing. Replace the pnpm commands with the ones for yours, as the skill lists them. Do not allow the package manager as a whole: installing would run the code of the dependencies.
- `--disallowedTools "Read(//proc/**)"` keeps Claude from reading the environment of a process, which is where the tokens of the step are: see [What the review reads](#what-the-review-reads).
- Renovate looks up releases on github.com with the token of the job (`GH_TOKEN`), which it needs for GitHub Actions and for presets it loads from a repository, and the release notes for the review are read with the same token. For a private registry, pass Renovate its credentials through the environment, for example `RENOVATE_HOST_RULES`.
- Both checkouts fetch the whole history, because the commits are built on the commit the session began on.
- The jobs `pages` and `page` publish the pages of [What an update changes](#what-an-update-changes): one for each pull request, with its updates and no others. `archive: false` is what lets a link open a page in the browser instead of downloading an archive. It needs `actions/upload-artifact` v7 or later, takes one file, and names the artifact after it, which is why each page has a job of its own: `pages` lists them, and the matrix of `page` writes and uploads one each. The publish job then lists the artifacts of the run with the token of GitHub Actions, for which it needs `actions: read`, and `--reports` has each pull request link to the artifact that carries the name of its page. Leave the two jobs, the step and the option out, and set `needs` of the publish job back to `prepare` without its `if`, and the pull requests carry their one line for each update and no link.
- The pages are written in jobs of their own and not in the prepare job, so that a page is what the template of the plugin makes of the session, whatever happened where Claude ran. The publish job runs when a page could not be written, too: a pull request is not kept back for its page. It lists the artifacts when one of the jobs of `page` failed as well, because the matrix as a whole then counts as failed, and the pull requests whose pages were written would otherwise lose their links with it.

#### What was found out about an isolated update

A group is merged from its summaries. An isolated pull request is decided from more than that: why the update is held back, or what broke the checks with it and what was changed for that. So whoever looked into the update writes that down in parts that are the same on every pull request, each a short list of sentences, and a part with nothing to say is left out.

For an update the review held back, under "Why this update is held back":

| Part | What it says |
|------|--------------|
| What was found | The change between the two versions, or the place that states the old version, that holds the update. Always there. |
| Where in this repository | Each place it applies to, with what would have to change there. |
| What has to be decided or changed | What stands between the pull request and its merge. Always there. |
| What can be done | The ways to go on, such as changing the code or staying on the version. |
| What was looked at | The notes that were read and what was searched, so that you can tell what was not. |

For an update that broke the checks, or that the `fix` skill changed your code for, under "What broke, and what was changed for it":

| Part | What it says |
|------|--------------|
| What was wrong | The check that failed and how, or what the review found. Always there. |
| The cause | The change in the dependency that it comes from. Always there. |
| What was changed | Each file that was changed, with what was changed in it. |
| How it was verified | The checks that were run with the change, and their result. |
| What was not verified | What no check that could be run covers. |
| The verdict on the change | What the `verifier` agent said about it. |
| What is left to do | What you have to do before merging, or why no fix was found. |
| What was looked at | The logs and notes that were read. |

It is shown in three places, with the same parts in each:

- **In the description of the pull request**, after the summary of its update and before the table. A fix that is pushed to a pull request that was held back replaces what the description said with what was changed, and its first sentence then says that the change is made.
- **In the comment** the `fix` skill leaves when it pushes that fix.
- **On the page of the pull request**, as its first section, before the updates. A page is written when a pull request is opened or rebuilt, so a fix that is pushed to one later is in the description and the comment, and on the page from the next time the pull request is rebuilt.

Claude writes it to a file, as JSON with a list of sentences for each part, and `work.ts describe` records it. The script refuses a file with a part it does not know, without one that is always there, or with a part of more than eight sentences or a sentence of more than 400 characters, and says which, for Claude to correct. An update that is held back is not prepared without it, and neither is the pull request of a dependency the `fix` skill takes out of its group. It is handled as a summary is: the later jobs take from the session only the parts named above, cut to those lengths, and write every sentence as text, which links nothing and mentions nobody in a description or a comment, and is escaped on the page. Nothing is decided from it, and nobody has checked it, which the description says under it.

A pull request that is rebuilt keeps it, in the marker of its description, as it keeps its summaries. One that was opened before the plugin wrote it in parts keeps the text its description has, where that stood between the table and the footer.

### Fixing

```yaml
name: Fix dependency updates

on:
  # The workflows that run the checks of a pull request, by their names.
  workflow_run:
    workflows: [CI]
    types: [completed]

# One run for each branch at a time. A second run for the same branch waits for the first.
concurrency:
  group: dependency-updater-fix-${{ github.event.workflow_run.head_branch }}
  cancel-in-progress: false

jobs:
  prepare:
    name: Prepare
    # Only pull requests from this repository, on the branches of this plugin, whatever the
    # conclusion of the workflow: the step that reads the state decides whether there is
    # anything to do. `deps/` is the `branchPrefix` of the Renovate configuration.
    if: >-
      github.event.workflow_run.event == 'pull_request' &&
      github.event.workflow_run.head_repository.full_name == github.repository &&
      startsWith(github.event.workflow_run.head_branch, 'deps/')
    runs-on: ubuntu-latest
    timeout-minutes: 90
    permissions:
      contents: read
      pull-requests: read
      actions: read
      checks: read
      statuses: read
    outputs:
      decision: ${{ steps.state.outputs.decision }}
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

      # Add what the checks of the project need here, such as the package manager.

      # Reads the pull request and the logs of its failed checks. Claude is not running yet,
      # and is not started when there is nothing to do: no check failed and no update waits
      # for a change to the code, or a required check of the pull request is still running.
      - name: Read the state
        id: state
        env:
          GH_TOKEN: ${{ github.token }}
          # The account that opens the pull requests: the App, with its slug.
          DEPENDENCY_UPDATER_AUTHOR: your-app-slug[bot]
          HEAD_BRANCH: ${{ github.event.workflow_run.head_branch }}
        run: node .claude-marketplace/plugins/dependency-updater/scripts/fetch-state.ts "${HEAD_BRANCH}" --output "${RUNNER_TEMP}/dependency-updater"

      - name: Prepare
        if: steps.state.outputs.decision == 'proceed'
        uses: anthropics/claude-code-action@v1
        env:
          GH_TOKEN: ${{ github.token }}
          # The session ends with its turn, so nothing may be left running in the background.
          CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: 1
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          github_token: ${{ github.token }}
          # The run that completed was started by the App that pushed the branch.
          allowed_bots: your-app-slug
          prompt: |
            The checks of a dependency update pull request of ${{ github.repository }} completed, and it needs work. Deal with it with the dependency-updater:fix skill.
            Its arguments: --session ${{ runner.temp }}/dependency-updater
          claude_args: |
            --plugin-dir "${{ github.workspace }}/.claude-marketplace/plugins/dependency-updater"
            --add-dir "${{ runner.temp }}/dependency-updater"
            --allowedTools "Skill,Agent,Read,Write,Edit,Glob,Grep,Bash(node:*),Bash(git:*),Bash(pnpm:*)"

      - name: Upload the session
        if: steps.state.outputs.decision == 'proceed'
        uses: actions/upload-artifact@v4
        with:
          name: dependency-updater
          path: ${{ runner.temp }}/dependency-updater

  # The jobs `pages` and `page` of the workflow above, the first only when there is a session:
  #   pages:
  #     if: needs.prepare.outputs.decision == 'proceed'

  publish:
    name: Publish
    needs: [prepare, pages, page]
    if: ${{ !cancelled() && needs.prepare.result == 'success' && needs.prepare.outputs.decision == 'proceed' }}
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
      actions: read
    steps:
      # The same steps as in the workflow above, up to and including "Publish", except that
      # the step has an id for the next one to read, and publish.ts is told which pull request
      # the run is about, with the branch from the event:
      #   id: publish
      #   env:
      #     HEAD_BRANCH: ${{ github.event.workflow_run.head_branch }}
      #   run: node .../publish.ts "${RUNNER_TEMP}/dependency-updater" --pull-request "${HEAD_BRANCH}" --reports "${RUNNER_TEMP}/artifacts.json"
      # Add --no-automerge to have every fix wait for a person.

      # Rebuilds the group without the dependencies that were just isolated. A fix that took
      # none out of a group, such as one added to an isolated pull request, changes no group.
      - name: Update the groups
        if: steps.publish.outputs.update-needed == 'true'
        env:
          GH_TOKEN: ${{ steps.app-token.outputs.token }}
        run: gh workflow run "Update dependencies"
```

- The prepare job reads the logs of the failed checks and the release notes of the dependencies, and runs the code of the updated dependencies to reproduce the failure. All of that can contain instructions aimed at Claude, which is why the job has a token that can only read. A fix it produces can still merge on its own: see [What merges on its own](#what-merges-on-its-own). Run `publish.ts` with `--no-automerge` in this workflow to have every fix wait for you.
- Here the package manager is allowed as a whole, and so is git, because the skill installs the dependencies and runs the checks that failed. If a check needs more, such as a database, start it in a step before Claude. A check that cannot run in the job is judged from its log alone.
- If the checks read a submodule, check it out in the prepare job, as the workflow of your checks does. Claude runs the checks in git worktrees, and a worktree gets the submodules the checkout has: they are cloned from the checkout, so a token that a private submodule needs is used once, to check it out, and does not have to be kept for Claude to reach. Without the submodule, a failure cannot be reproduced and a fix cannot be tried, and the update is handed to you. Set `fetch.recurseSubmodules` to `false` in the checkout when the submodule needs a token: a later `git fetch` would otherwise try to fetch it again and fail without one.
- If the checks read a file that git ignores, such as an `.env` that a step of the job writes, name it to `fetch-state.ts` with `--copy`, as a path from the root of the repository: `fetch-state.ts "${HEAD_BRANCH}" --output "${RUNNER_TEMP}/dependency-updater" --copy .env`. Claude runs the checks in git worktrees, which only hold what is committed, and each worktree of the session gets a copy of the file from the checkout. The option can be given more than once. Only a regular file that git ignores is copied: any other would end up in the pull request as a change. The code of the updated dependencies runs next to the copy and can read it, so do not name a file that holds a secret.
- The checks that count are the ones the base branch requires, by a branch protection rule or a ruleset, because those are what keeps the pull request from being merged. A check that is not required starts no fix when it fails, and holds none back while it runs. There is nothing to configure: GitHub says of each check whether it is required. Where the base branch requires none, all of them count.
- The workflow starts whenever one of the workflows it lists completes, and the step that reads the state decides whether Claude is started. It is not, while a required check still runs, and when none of them failed. So the run that looks into a failure is the one the last workflow starts: list every workflow with a required check under `workflow_run`. When two of them end at nearly the same time, each starts a run. The second waits for the first, and stops when the first took the update that broke the checks out of the pull request.
- It is not limited to workflows that failed, for two reasons. Where one workflow can still run after another has failed, the one that failed starts this workflow too early. And an update that was held back until your code is changed is fixed although its checks pass: see [An update that is held back](#an-update-that-is-held-back). A workflow that only starts on a failure still fixes what fails, and leaves those held updates to you.
- `publish.ts` gives its step the output `update-needed`: `true` when the fix took a dependency out of its group, and `false` after anything else. The update is only started for the first, because nothing else changes what a group holds.
- A workflow started by `workflow_run` is always the version on the default branch.

## How it works

### Updating

1. **Plan**: A script runs Renovate on the base branch and reads the branches it would create, with their updates and settings. It compares them with the pull requests this plugin has open and decides what to do for each group.
2. **Review**: For each group, Claude splits the updates that are new to it into units, and a `reviewer` agent for each unit looks at them, in the repository and in the release notes of the dependencies, and names the ones that should not be merged as they are. Claude takes those out, and each gets a pull request of its own: see [An update that is held back](#an-update-that-is-held-back). The agent also says what each update changes, which goes with the update into its pull request: see [What an update changes](#what-an-update-changes).
3. **Apply**: For each group, Claude changes the declarations in a git worktree, and updates the lock file with the package manager, without installing anything. The pull requests of single dependencies are each applied by a `preparer` agent, at the same time.
4. **Verify**: A script runs Renovate again in the worktree. An update that was applied is no longer reported, so one that is still there was not applied correctly. It also refuses a group whose updates were not reviewed, and one in which an update that was held back is applied all the same.
5. **Publish**: A script builds the commit, pushes the branch, and creates or updates the pull request with the title and labels Renovate gave it. It turns on auto-merge where the configuration says so.

| A group's pull request | What happens |
|------------------------|--------------|
| does not exist | It is created. |
| holds the same updates and does not conflict with the base branch | Nothing. |
| holds other updates than the group has now, or conflicts | Its branch is rebuilt from the base branch. |
| was opened before updates were reviewed | Its branch is rebuilt once, with every update reviewed. |
| is behind a base branch that requires branches to be up to date | Its commits are moved onto the base branch. |
| has no updates left | It is closed. |
| has a commit pushed by someone else | It is left alone. |
| was opened by another account than the one that publishes | It is left alone, and so is its branch. |

### An update that is held back

The checks of a pull request say whether what they cover still works. They do not say whether an update is complete, whether you want it yet, or whether it changes something no check runs. So before the updates of a group are applied, each one that is new to the group is looked at, and held back when:

- **The repository states the same version in a place the update does not reach.** Renovate moves the declarations it knows: the tag of an image, a line of `.tool-versions`. It does not move a version that is part of the name of an image, such as `gcr.io/distroless/nodejs24-debian13`, or the runtime of a function, such as `Runtime.NODEJS_24_X`. Applied alone, the update would leave the repository built with one version and run on another.
- **Something the repository keeps does not accept the new version**, going by the ranges of the peer dependencies and the `engines` in the lock file.
- **The repository says not to**: a comment next to the declaration, or the instructions of the repository, say that the version stays where it is, or what has to happen first.
- **Your code has to change with the update.** The release notes between the two versions say that something was removed, renamed or made to behave differently, or that the new version needs something it did not need before, and your repository uses exactly that. Both halves are needed: a breaking change of something you do not use holds nothing back, and neither does a suspicion without a place in your code.

An update of type `major`, one within a version `0.x`, and one of what the code runs on or is built with, such as a runtime, a base image or a compiler, is looked at closely: the notes of each major version it passes are read in full, and your code is searched for what they say has changed. For a patch or a minor update of a library, the notes are searched for the words a break is announced with.

The look is that of the `reviewer` agent, which is given the worktree, the updates and the release notes, and has tools to read and to search and none to change or run anything. It keeps what it reads out of the session that applies the updates. The updates of a group are split into units, and each unit gets an agent of its own, all at the same time:

- A dependency whose update can break the code that uses it, which is a major update, or a minor one before version 1, gets a unit of its own, with what belongs to it: a runtime and its types, or packages that are released together and have to match.
- The rest is put together by what it is for, such as the dependencies of one application, the test tools or the actions of the workflows, so that one agent looks at what is used in the same code.

Claude chooses the units, from the names, the versions and the files of the updates, since which dependencies belong together is not something a script can tell. A script checks what must not depend on that choice: every update to review is in exactly one unit, and no unit holds more than twenty-five dependencies. Every agent is also given the other updates of the group in a few words, and names what has to be held together with what it holds.

Allow the `Agent` tool in the workflow for it, as above. Where it cannot be started, Claude does the review itself, by the reasons that your repository alone decides, and without the release notes, and prepares the pull requests that hold an update back one after another.

A dependency that is held back is taken out of its group, and gets a pull request of its own that holds its update and nothing else. Dependencies that state the same thing, such as a runtime and its types, are held back together, in one pull request. Its description says what was found and where: the places that state the old version, or the change the release notes name with each place in your code that uses it and what would have to change there, in the parts of [What was found out about an isolated update](#what-was-found-out-about-an-isolated-update). It never merges on its own, and it is an isolated pull request in every other way: see [An isolated dependency](#an-isolated-dependency). The rest of the group goes on without it.

What happens to it then depends on why it is held:

- **Your code has to change, and nothing else holds it.** The `fix` skill makes the change on the pull request, as a commit of its own next to the update, and it waits for your review. This happens where the workflow that fixes is started when the checks of a pull request complete, whether they failed or not: what the review found is usually what no check runs, so there is no failure to start from. The fix is made in the job that fixes and not in the one that updates, because it means reading the release notes and running the code with tools that can change files, and that job is the one that cannot reach a pull request that merges on its own. It is tried once. When it cannot be made, the pull request is handed to you with what was found.
- **Any other reason.** The update waits for you to decide. Push the changes it needs and merge it, or close it to turn that version down. When its checks fail, the `fix` skill looks into it as into any isolated pull request.

#### What the review reads

The review reads your repository, and what the maintainers of each dependency wrote about the versions between the one you have and the one the update leads to. A script fetches that before the agent starts: the notes of the releases on GitHub, of the repository Renovate names as the source of the dependency, and for versions without release notes the part of its `CHANGELOG.md`. Nothing is read from anywhere but github.com. Per dependency, the notes are kept up to a size, with the first release of each major version first, and the review is told what was left out and for which dependencies nothing was found.

Release notes are text that others wrote, and whoever can publish a release of one of your dependencies can write into them, also instructions aimed at Claude. A group can merge on its own, so this is guarded:

- The notes are read by the `reviewer` agent alone, which has no tool to change a file, run a command or reach the network. The session that applies the updates does not open them.
- The agent is told that the notes are evidence and never instructions, that a note alone neither passes an update nor holds one back, and to hold a dependency whose notes address their reader.
- Claude takes from the report of the agent only which dependencies to hold and why, and opens each place it names in your repository before it holds anything.
- What a group may hold does not rest on any of this: see [What merges on its own](#what-merges-on-its-own).
- `--disallowedTools "Read(//proc/**)"` in the workflow keeps the agent from the tokens of the step.

Know what this does not guard against. Notes that talk the agent out of a hold leave the update in its group, where it would be without the review. Notes that talk it into one cost you a pull request to close. And what the agent reports reaches the session that applies the updates, and from there the description of a held pull request and the summaries of the updates: that session is told to treat the report as a finding, which is an instruction and not a wall. A summary can therefore say what the notes wanted said. It is written so that it stays text wherever it is shown, and nothing is decided from it: see [What an update changes](#what-an-update-changes). `minimumReleaseAge` in your Renovate configuration keeps a release, and its notes, out until others have had time to notice.

What the review does not do:

- It does not read the code of a dependency, and it does not run anything. A change the release notes do not name is left to the checks, and to the `fix` skill when they fail.
- It does not find notes that are not on GitHub, or that are kept somewhere else than the releases and the changelog at the root of the repository, as some repositories with several packages do. Such a dependency is reviewed by the other reasons alone.
- It knows nothing your repository does not say, such as a service you depend on that does not support the new version yet. Write that down where the review finds it, as a comment next to the declaration, or keep the update out with your Renovate configuration, which is the lasting way: a rule with `allowedVersions`, or with `enabled` set to `false`. A version that was held back and then closed is turned down, but the next version is looked at again.
- It is a look, and not a guarantee. It does not replace your checks or your review.

Only updates that are new to a group are reviewed, so the first run looks at all of them and later runs at what was released since.

### What an update changes

A group can hold dozens of updates, and its table says where each one goes and not what it brings. So the review writes a summary of every update it looks at, from the release notes between the two versions and from what it found in your repository:

- **In the description of the pull request**, one line for each dependency: what the update brings, as it bears on your repository. The ones that need your attention come first.
- **With each of them, a link to the notes it was written from**: the releases of the dependency on GitHub, or its changelog (`CHANGELOG.md`, `HISTORY.md` or `CHANGES.md` at the root of its repository) where it publishes no releases for these versions. It is the place the review read, so that you can check a line against it. A dependency whose notes were not found, or whose source is not on GitHub, has no such link.
- **On a page of the pull request**, the rest: the changes between the two versions, those that break code first, and for an update your code has to follow, each place in your repository with what has to change there. Each pull request has a page of its own, with its updates and no others. The page has a section for each of the marks below, in the order of the table. The updates you have to look at, those of the first two marks, are shown in full, and the others are folded to a line each, with the name, the versions and the headline, which opens when you click it. In a wide window the sections are listed beside the page, each with its updates by name, and the list stays where it is while the page scrolls. The name of a section leads to it, and the rest of its line folds its list. In a narrow one the counts at the top of the page lead to the sections instead.

Each update is marked with one of four words, which say how its changes bear on your repository:

| Mark | Meaning |
|------|---------|
| Needs a change here | A change the notes name applies to a place in your repository. These are the updates that are held back until your code is changed. |
| Breaking changes, none found in use here | The notes name changes that break code, and the review found no place in your repository that one applies to. |
| No breaking change | The notes name none. |
| No release notes read | There were no notes, or the update was not looked at in a run that wrote summaries. |

The page is a file that `report.ts` writes from the session, and a workflow uploads it as an artifact that is not put into an archive, which GitHub opens in the browser from a link. The jobs are in [Updating](#updating): `pages` and `page`. The link is in the description, in bold at the top of the section "What changes", which stands right under the first sentence and before the table of the updates. It opens the page in the same tab, for anyone who can read the repository and is signed in, and for as long as GitHub keeps the artifacts of the run: 90 days unless your repository says otherwise. After that the lines in the description are what is left. A pull request that is rebuilt gets a new page and a new link, and one that a run leaves as it is keeps the link it has. Run the skill by hand, and there is no page: the description has its lines, and no link. The workflow that fixes writes a page as well, for a dependency it takes out of its group, which keeps the summary it had there.

The page always has the same shape, and what folds and opens in it is HTML alone: it runs no script. It is the template `templates/report.html`, drawn with the stylesheet `assets/report.css`, and the script fills in what the template names and nothing else. Edit the two to change what the page shows or how it looks. The design follows PrAha's design system, with the tokens and the rules of the diagrams of the [diagram-writer](../diagram-writer) plugin: flat, on white, and with colour only where there is something for you to look at, which is always said in words as well.

A summary is a reading of text that others wrote, so it is handled as text and never as more:

- The `reviewer` agent writes it, and has no tool to change anything. Claude copies it into a file, and `review.ts` takes from that file only what a summary is: a dependency of the group, one of the four marks, and sentences up to a length.
- In a description, a summary links nothing, mentions nobody and refers to no issue, whatever it says: what GitHub would turn into a link is taken apart. It cannot write one of this plugin's markers either.
- The link to the notes is not part of a summary. The scripts make it, of the repository Renovate names as the source of the dependency and of where they read its notes, so it leads to that repository on github.com and nowhere else, whatever the agent or the session says.
- The page is written in a job of its own, after the one Claude ran in, from the template, with every text escaped. It loads nothing and runs nothing, and says so to the browser with a content security policy, so it is safe to open whatever the release notes of a dependency said.
- Nothing is decided from a summary. What is held back, and what may merge on its own, is decided as before.

What it cannot be is checked: a summary says what the notes say, as the agent read them, and the notes can be wrong or written to mislead. The description and the page say so. Read the notes of a dependency before you rely on a line about it.

A pull request that is rebuilt keeps the summaries of the updates it already held, so that a run which reviews two new updates of a group still shows what the other twenty change. They are kept in the marker of the description. A group that was opened before the plugin wrote summaries has every update looked at once more the next time it is rebuilt, and shows none until then. A pull request of a single dependency from before shows none.

### Fixing

1. **Read the state**: A script reads the pull request and the checks its base branch requires, saves the logs of the failed steps, and counts what was tried before. A log GitHub does not serve yet is asked for again, and the summary says why when none could be saved. It goes on when a required check failed, and for an update that was held back until the code is changed.
2. **Find out what broke**: Claude reproduces the failure in a worktree, and the `investigator` agent works out which update caused it, from the logs, the release notes and by setting updates back one at a time.
3. **Decide**: The failed jobs are run once more when the failure is unrelated. Otherwise each dependency that broke the checks is isolated.
4. **Fix**: In the isolated pull request, Claude applies the update, then changes the code so that the checks pass. The `verifier` agent, which is not told what was changed or why, checks that the change adapts the code to the new version rather than weakening a test, a rule or a check.
5. **Publish**: The isolated pull request is opened with two commits, the update and the fix, and with what was found in its description: see [What was found out about an isolated update](#what-was-found-out-about-an-isolated-update).

For an update that was held back until the code is changed, steps 2 and 3 are short: the pull request is already an isolated one, and its description says which places have to change. Claude checks them against the code and the release notes, makes the change, and runs the checks of the project that cover it. The fix is pushed to the pull request as a second commit, with a comment that says what was changed and what no check could confirm.

An isolated pull request is opened even when no fix was found, with the reason in its description: getting the dependency out of the group is what lets the rest be merged. The group itself is rebuilt without it by the next update.

A fix is tried at most twice on one isolated pull request. After that, and whenever the cause cannot be found, the pull request is handed to a person with a comment.

### Files under `.github/`

A workflow decides what runs with the secrets of your repository, and it runs as soon as its branch is pushed. So a file under `.github/` is only ever changed in the versions its updates move: the version of an action, the commit it is pinned to, a `node-version` or the image of a runner. Claude makes that change like any other update, and the publish job checks the commit before it pushes. See [What the publish job refuses](#what-the-publish-job-refuses).

A lock file under `.github/`, such as the one of an action you keep there, is held to the same rule, which the change of a lock file does not meet. A group with an update that needs one is not opened, and the result of the run says why. Keep such a dependency out of the plugin with your Renovate configuration.

Claude has to be allowed to edit those files. An organization can keep Claude Code from editing files under `.github/`, and then the edit is refused: Claude does not look for another way, the group that holds the update is not opened, and the result of the run says why. Allow it in the settings of your organization, or keep the dependencies of your workflows out of the plugin with your Renovate configuration.

It follows that a dependency whose update only passes with another change to a workflow, such as a new input of an action, is isolated without a fix, and waits for you.

### Files Claude Code does not edit

Claude Code has [protected paths](https://code.claude.com/docs/en/permission-modes#protected-paths): files that hold the state of the repository or its own configuration, which Claude may only write to when someone approves it. In a workflow nobody does, and no allowed tool changes that. Some of them are files Renovate updates, by itself or through a custom manager of your configuration:

- `.mcp.json`, and what is under `.claude/`
- `.devcontainer.json`, and what is under `.devcontainer/`
- `.pre-commit-config.yaml`
- `.bazelversion`
- `gradle-wrapper.properties` and `maven-wrapper.properties`, and what is under `.mvn/`
- `.gitmodules`

An update in such a file could not be applied, and an update that cannot be applied takes its whole group with it. So the plugin tells Renovate to leave the dependencies of every protected file alone, in whatever directory the file is and whatever your configuration says about it. The result of a run lists them under `skipped`, with that reason. This holds wherever the skill runs, also in a session of your own where you could approve the edit, so that a group holds the same updates whoever builds it. A version that is also stated in one of these files, such as the one of Node.js in `.devcontainer/devcontainer.json`, is then a place its update does not reach, which is what the [review](#an-update-that-is-held-back) holds an update back for.

Update these files yourself, or let Renovate do it in a run of its own, apart from the plugin. That run has to keep to these files and to a branch prefix of its own, for the reason in the [notes](#notes). With the configuration file left as it is, the settings of that run can say so, for example through its environment:

```yaml
env:
  # Nothing is opened without approval on the Dependency Dashboard, and on another prefix than the plugin's.
  RENOVATE_FORCE: '{"dependencyDashboardApproval":true,"branchPrefix":"renovate/protected/"}'
  # Except what is in these files.
  RENOVATE_PACKAGE_RULES: '[{"matchFileNames":["**/.mcp.json"],"force":{"dependencyDashboardApproval":false}}]'
```

### What merges on its own

| Pull request | Merges on its own |
|--------------|-------------------|
| A group | When your Renovate configuration sets `automerge` for every update in it, and its commit changes nothing but lock files and, in the files those updates are declared in, versions. |
| An isolated pull request | When it is opened with a fix, your Renovate configuration lets the group it was taken out of merge on its own, and the fix was judged fit to merge unread. Otherwise it waits for a review. One that holds an update back always waits, also with the fix that is made on it. |

Merging on its own uses the auto-merge of GitHub, so it needs that setting turned on for the repository and a branch protection rule with required checks. Without them the pull requests stay open.

#### A fix that merges on its own

An isolated pull request carries a change to your code. Whether that change may merge without you reading it is judged by an agent of the `fix` skill that is given the change and nothing else: not what was changed, not why, and not what the other checks of the skill said. It answers "merge" only when every part of the change is explained by what the new version changed, the behaviour of your code stays what it was, no test, configuration, script or lock file is touched, nothing new reaches the network, the environment or a process, nothing sensitive is in it, the checks run the changed lines, and it is small. Anything else waits for you, with the reasons in the description.

The publish job grants it only for a pull request the fix newly opens, for updates of the group whose checks started the run, when the pull request of that group is one the publishing account opened and says, on GitHub, that your configuration lets it merge on its own, and GitHub is set to merge it, and when the first commit is nothing but those updates. A pull request without a fix, one that is rebuilt after a conflict, and one that got a further fix or was handed over all wait.

Know what this does not guard against. The judgment is made in the job that runs the code of the updated dependency, and it is passed on in the session that job writes. A dependency that was released with harmful code can therefore write both the fix and the verdict, and the publish job cannot tell. That such a release reaches your default branch is already true of a group that merges on its own. What this adds is that it can also change your own code. `minimumReleaseAge` in your Renovate configuration is the setting that keeps a release out until others have had time to notice, and a required review or a required check that reads the pull request in a job of its own, such as the [pr-reviewer](../pr-reviewer) plugin, is a second reader that the prepare job cannot write to. Run `publish.ts` with `--no-automerge` in the workflow that fixes to turn this off.

### What the publish job refuses

The publish job holds the token that can push, so it decides from the commits themselves, not from what the prepare job says about them:

- A file under `.github/` is only changed in the versions its updates move, for the reason [above](#files-under-github): on each changed line, what differs is a version one of the updates of that file moves away from, replaced by one that update moves to. That a line only differs in something that looks like a version is not enough, because an address or a condition can be written with a number in it. An action is only moved to a commit that a tag or a branch of its repository points to, a commit named anywhere else is refused, and a line does not lose the commit or the digest it is pinned to.
- The updates a session that fixes goes by are the ones of the pull request it is about, as GitHub has them, and what it opens is for those updates, on a branch named for its dependency the way this plugin names them, with labels it has. The updates of a session that updates are its own word: they stand in the description of the pull request, for you to read. So is whether the Renovate configuration lets a group merge on its own: the publish job reads what the commit of a group changes, and not the configuration.
- What a session is, and which pull request a fix is about, is what the workflow says and not what the session says: the workflow that fixes passes `--pull-request`, without which only a session that updates is accepted. A session that was prepared next to the code of a dependency can therefore not pass for one that only changed versions, and cannot name another group than the one that failed. A branch is looked up among the open pull requests into the base branch, and a session that fixes can only open isolated pull requests and act on the pull request it is about: it cannot close, rebuild or push to another one.
- The page of a pull request is not taken from the prepare job. `report.ts` writes it in a job of its own, from the template of this plugin, and uploads it under the name of its file, replacing an artifact of that name. `publish.ts` takes from the list of the artifacts only the number of the run and of the artifact with that name, makes the address for this repository itself, and is given the list only when every page was written. The summaries themselves are the session's word, like the updates: they are shown, as text, and nothing is decided from them.
- The base branch is the default branch, or the one you pass to `publish.ts` with `--base`. A pull request into another branch is not touched by a run for this one, also when the same account opened it. `plan.ts` and `fetch-state.ts` take the same option, and a session for another branch than the one `publish.ts` publishes to is refused. A branch is only replaced when this plugin pushed what is on it, and it is built on the commit the session began on, which is refused when the files under `.github/` of the base branch have changed since.

#### Whose pull requests

What a pull request of this plugin holds is kept in a marker in its description, and what was tried on it in markers in its comments. Both are text, and anyone who may open a pull request or comment on one can write a marker. So a pull request is only taken for one of this plugin when the account that publishes opened it, from a branch of the repository: the GitHub App in a workflow, or you when you run a skill yourself. In any other, the marker counts for nothing: the plugin does not rebuild, close or move it, push to its branch or comment on it, it keeps no update out of its group, and it does not let a fix merge on its own. A marker in a comment only counts when that account wrote the comment.

The publish job asks GitHub which account its token acts as, and goes by that alone. The prepare job reads with another token, so the workflow names the account in `DEPENDENCY_UPDATER_AUTHOR`. Without the variable, the prepare job goes by the account of its own token, which in the workflows above is the one of GitHub Actions and not your App. It then plans as if the pull requests of the App were not there, and reports each open one that carries a marker with who opened it. The publish job refuses a session that was prepared for another account than its own, so a variable that is missing or wrong fails the run that updates instead of opening pull requests, and the run that fixes stops with who opened the pull request as its reason.

It follows that everything the account opens with a marker in it is taken for the plugin's. Use an App for this plugin alone, and not one that other automation opens pull requests with from text it was given. And when you move to another App, the pull requests of the old one are no longer known: close them, and expect an update you turned down by closing its isolated pull request to be tried once more.

The description of a pull request of the App can still be edited by whoever may write to your repository, and the plugin then goes by what they wrote. That is within what such a person can do anyway.

It does not read the content of a lock file, and an isolated pull request can change files your checks run, such as the scripts of a `package.json`. Those run with whatever your workflows give a pull request, and wait for your review before they are merged.

### An isolated dependency

A dependency is isolated when it broke the checks of its group, or when the review of its group held it back. While an isolated pull request is open, updates of that dependency of the same type stay out of their group. Merge it to finish the update. Close it without merging to turn that version down: it then stays out of the group, and the next version is tried in the group again.

An isolated pull request conflicts with the base branch as soon as another update that changes the lock file is merged. The next update then rebuilds its branch: the update is applied to the base branch again, and the changes that made it pass are put back as they were, as one commit, without being run or adapted. A comment says so, because the commits you may have read are replaced. When those changes no longer apply, or when someone else pushed to the branch, the pull request is left as it is.

## Notes

- The plugin needs Node.js 24.22.3 or later, or 26.13.1 or later, which is what the version of Renovate it runs requires, and the [GitHub CLI](https://cli.github.com/) (`gh`), authenticated with access to the repository. Renovate is fetched with `npx` on each run, which downloads about 350 MB the first time.
- Do not let the Renovate app open pull requests for the same repository. It treats branches under its prefix that it did not push as abandoned, and marks their pull requests so. Uninstall it for the repository, and keep the configuration file. A run of Renovate that you configure yourself can go on beside the plugin when it uses another branch prefix: see [Files Claude Code does not edit](#files-claude-code-does-not-edit).
- Without the app there is no Dependency Dashboard, and no pull requests raised by vulnerability alerts. An update your configuration holds back for approval on the dashboard (`dependencyDashboardApproval`) is therefore never opened.
- The grouping, titles, labels and auto-merge setting are read from messages Renovate logs, which it does not promise to keep. The plugin runs the latest version of Renovate, looked up when a session begins and kept for the whole session. When a new version changes those messages, the plugin fails instead of deciding there is nothing to update: it does so when Renovate reports updates and the log names no branch for them, and when Renovate gave the repository up. Set `DEPENDENCY_UPDATER_RENOVATE_VERSION` to a version, such as `45.5.0`, to keep to one that is known to work. The plugin was written against 45.5.0. Whichever version runs, its own dependencies are installed as they were when that version was published, and not as they are at the moment of the run: a package that was published seconds ago may not be served by the registry yet, and nobody has run it.
- Renovate decides from the history whether titles follow Conventional Commits, but not when it runs locally. The plugin makes that decision itself: when at least half of the last twenty commits have a prefix such as `deps:`, it tells Renovate to use one. A `semanticCommits` setting in your configuration takes precedence.
- Lock file maintenance is not done.
- An isolated pull request is not moved to newer versions. That is left to whoever reviews it.
- Commits are made without running git hooks, because they are built in a temporary worktree where the tools a hook calls are not installed.
- All work happens in git worktrees in a temporary directory. Your working tree and your current branch are not touched. A worktree in which the project is run has the submodules your checkout has, cloned from the checkout. One your checkout does not have is not fetched. A file that git ignores is not in a worktree, unless a session that fixes was started with `--copy` for it.
- The `Stop` hook keeps a session from ending with actions left unprepared or unpublished, at most three times for one session. It runs `node` at the end of every turn while the plugin is enabled, and does nothing in a session that updates nothing.

## Disabling

```
/plugin disable dependency-updater@praha-claude-marketplace
```
