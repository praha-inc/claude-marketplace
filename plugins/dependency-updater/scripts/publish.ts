/**
 * Publishes a session: turns the patches work.ts saved into commits, pushes them, and
 * creates, updates or closes the pull requests. This is the only script of the plugin that
 * changes anything on GitHub, and it runs no code of the repository or of its dependencies,
 * so it can run in a job of its own that holds the token to write with.
 *
 * Usage: node publish.ts <session directory> [--pull-request <number, URL or branch>] [--dry-run] [--no-automerge] [--base <branch>] [--reports <file>]
 *
 * - `--pull-request` names the pull request whose failed checks a `fix` session deals with.
 *   It is required for a `fix` session, and a session of the other kind is refused with it.
 * - `--dry-run` builds the commits, which shows that the patches apply, and prints what
 *   would be done. Nothing is pushed and nothing on GitHub is changed.
 * - `--no-automerge` keeps every pull request of the session from merging on its own.
 * - `--base` names the base branch, when it is not the default branch of the repository.
 * - `--reports` is a file with the artifacts of the workflow run, as GitHub lists them
 *   (`gh api repos/<owner>/<name>/actions/runs/<run>/artifacts`). A workflow uploads the page
 *   report.ts writes for a pull request as an artifact that carries the name of the file,
 *   and a pull request with a summary of its updates links to the artifact of that name.
 *   Nothing but the numbers of the run and of the artifact is taken from the file: the
 *   address is that of this repository. A file that is not there is the same as none, so
 *   that a workflow can leave the step that writes it out when no page was uploaded.
 *
 * In a workflow, the step gets the output `update-needed`: `true` when a `fix` session took
 * a dependency out of its group, which the `update` skill then has to rebuild without it,
 * and `false` otherwise.
 *
 * The session may come from a job that ran code of the dependencies it updates, so it is
 * not taken at its word. What it may do is decided from the options of this script, from
 * GitHub and from the commits themselves, and each check below says what it guards. The
 * README lists them for whoever sets the plugin up, under "What the publish job refuses".
 * What stays with the checks of the pull request and with whoever reviews it: the content
 * of a lock file is not read, and an isolated pull request can change files outside
 * `.github/` that the checks run.
 *
 * Commits are made without running hooks: they are built in a temporary worktree, where the
 * tools a hook calls are not installed.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { investigationBlock, investigationMarkdown, investigationOf } from './investigation.ts';
import {
  actionFiles,
  branchPrefix,
  COMMENT_MARKERS,
  currentRepository,
  decodeMarker,
  describeChange,
  displayTarget,
  errorMessage,
  FOOTER_START,
  gh,
  ghJson,
  git,
  gitRaw,
  isOpenedBy,
  isRecord,
  isUpdate,
  namedPullRequests,
  notesOf,
  PUBLISHED_FILE_NAME,
  readSession,
  reportName,
  run,
  setOutput,
  slug,
  summaryBlockOf,
  tokenAccount,
  updateKey,
  withMarker,
  withSemanticPrefix,
} from './shared.ts';
import { boundSummaries, fittingSummaries, summaryBlock } from './summaries.ts';
import { changesVersionsOnly, versionsIn } from './version-change.ts';

import type { Action, Author, CloseAction, CommentAction, FixAction, Investigation, Marker, OpenAction, RebaseAction, RerunAction, Session, Summary, Update } from './shared.ts';
import type { Expected } from './version-change.ts';

/** The names of the lock files a commit that only updates dependencies may change. */
const LOCK_FILES = new Set([
  '.terraform.lock.hcl',
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'composer.lock',
  'conan.lock',
  'deno.lock',
  'flake.lock',
  'Gemfile.lock',
  'go.sum',
  'go.work.sum',
  'gradle.lockfile',
  'mix.lock',
  'MODULE.bazel.lock',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'Package.resolved',
  'packages.lock.json',
  'pdm.lock',
  'Pipfile.lock',
  'pixi.lock',
  'pnpm-lock.yaml',
  'Podfile.lock',
  'poetry.lock',
  'pubspec.lock',
  'uv.lock',
  'yarn.lock',
]);

type PullRequest = {
  /** The id of the node, which the GraphQL API names the pull request by. */
  id: string;
  number: number;
  url: string;
  state: string;
  title: string;
  body: string;
  author: Author;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isCrossRepository: boolean;
  autoMergeRequest: unknown;
};

type Outcome = {
  action: string;
  type: Action['type'];
  result: 'done' | 'skipped' | 'failed';
  detail: string;
  url?: string;
  warnings?: string[];
};

type Context = {
  directory: string;
  session: Session;
  dryRun: boolean;
  /** The base branch as it is on the remote now, which may be ahead of where the session began. */
  baseHead: string;
  defaultBranch: string;
  /**
   * The pull request a `fix` session is about, as whoever started this script named it, and
   * what its description on GitHub says it holds. Both as they were when this run began.
   * Null for an `update` session.
   */
  about: { pullRequest: PullRequest; marker: Marker } | null;
  /** Whether a pull request of this session may merge on its own at all. */
  automerge: boolean;
  /** The account the token acts as, which opens the pull requests of this plugin. */
  publisher: string;
  /** The address of the page of each pull request that has one, by the name report.ts gives the file of its action. */
  reports: Map<string, string>;
};

const PULL_REQUEST_FIELDS = 'id,number,url,state,title,body,author,headRefName,headRefOid,baseRefName,isCrossRepository,autoMergeRequest';

/**
 * Whether a pull request is one of this plugin, as far as who opened it goes: the account
 * that publishes, from a branch of the repository. The marker in its description is not
 * enough: anyone who may open a pull request can write one.
 */
const isOwn = (context: Context, pullRequest: { author: Author; isCrossRepository: boolean }): boolean => {
  return !pullRequest.isCrossRepository && isOpenedBy(pullRequest, context.publisher);
};

const fetchPullRequest = (number: number): PullRequest => {
  return ghJson<PullRequest>(['pr', 'view', String(number), '--json', PULL_REQUEST_FIELDS]);
};

/** The one pull request `--pull-request` names. It goes into the base branch, also when a number names it. */
const findNamedPullRequest = (value: string, base: string): { number: number; url: string } => {
  const named = namedPullRequests(value, base).filter((candidate) => candidate.baseRefName === base);
  const [found] = named;
  if (found === undefined || 1 < named.length) {
    throw new Error(`"${value}" does not name one pull request of this repository into ${base}.`);
  }
  return found;
};

const remoteHead = (branch: string): string | null => {
  const line = git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]);
  return line === '' ? null : (line.split('\t')[0] ?? null);
};

const assertBranchName = (branch: unknown, context: Context): string => {
  if (typeof branch !== 'string' || run('git', ['check-ref-format', '--branch', branch]).status !== 0) {
    throw new Error(`"${String(branch)}" is not a valid branch name.`);
  }
  if (branch === context.session.baseRef || branch === context.defaultBranch) {
    throw new Error('The branch of an action is the base branch itself.');
  }
  return branch;
};

const assertNumber = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`"${String(value)}" is not the number of a pull request.`);
  }
  return value;
};

const assertText = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`The action has no ${name}.`);
  }
  return value;
};

const readNotes = (context: Context, id: string): string => {
  const { notes } = actionFiles(context.directory, id);
  return existsSync(notes) ? readFileSync(notes, 'utf8').trim() : '';
};

const outcome = (action: Action, result: Outcome['result'], detail: string, rest: Pick<Outcome, 'url' | 'warnings'> = {}): Outcome => {
  return { action: action.id, type: action.type, result, detail, ...rest };
};

/** Why an action is left undone without anything having gone wrong: what it is for is no longer there. */
class Skip extends Error {}

/**
 * The pull request an action names, with what its marker says. Only an open pull request of
 * this plugin into the base branch of the session is one to act on: one into another branch
 * belongs to the runs for that branch, and a commit built on this one would carry this
 * branch into it.
 */
const ownPullRequest = (context: Context, number: unknown): { pullRequest: PullRequest; marker: Marker } => {
  const pullRequest = fetchPullRequest(assertNumber(number));
  const marker = decodeMarker(pullRequest.body);
  if (pullRequest.state !== 'OPEN' || marker === null || !isOwn(context, pullRequest) || pullRequest.baseRefName !== context.session.baseRef) {
    throw new Skip(`#${pullRequest.number} is not an open pull request into ${context.session.baseRef} that ${context.publisher} opened with this plugin.`);
  }
  return { pullRequest, marker };
};

/**
 * Runs a step in a temporary worktree at a commit. The commits it makes there are not on
 * any branch: they are pushed by their id.
 */
const inWorktree = <T>(start: string, step: (worktree: string) => T): T => {
  const temporary = mkdtempSync(path.join(tmpdir(), 'dependency-updater-publish-'));
  const worktree = path.join(temporary, 'tree');
  git(['worktree', 'add', '--detach', worktree, start]);
  try {
    return step(worktree);
  } finally {
    run('git', ['worktree', 'remove', '--force', worktree]);
    rmSync(temporary, { recursive: true, force: true });
  }
};

/** Applies patches on top of a commit, each as a commit of its own, and returns the last one. */
const buildCommits = (start: string, commits: { patch: string; message: string }[]): string => {
  return inWorktree(start, (worktree) => {
    for (const { patch, message } of commits) {
      git(['apply', '--index', patch], worktree);
      git(['commit', '--quiet', '--no-verify', '--message', message], worktree);
    }
    return git(['rev-parse', 'HEAD'], worktree);
  });
};

/** The files that differ between two commits. Separated by NUL, which leaves unusual names as they are. */
const changedFiles = (start: string, head: string): string[] => {
  return gitRaw(['diff', '--name-only', '-z', '--no-renames', start, head]).split('\0').filter((file) => file !== '');
};

/** How one file differs between two commits, without lines of context. */
const patchOf = (start: string, head: string, file: string): string => {
  return gitRaw(['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-renames', '--unified=0', start, head, '--', file]);
};

/** An action or a reusable workflow that is used at a commit: `owner/repository[/path]@<commit>`. */
const USES_COMMIT = /^\s*(?:-\s*)?["']?uses["']?\s*:\s*["']?([\w.-]+\/[\w.-]+)(?:\/[^@\s"']*)?@([0-9a-f]{40})(?![0-9a-f])/i;

/** The id of a commit, wherever it stands on a line. */
const COMMIT = /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/gi;

/**
 * The commits the branches and tags of a repository on github.com point to. GitHub also
 * serves a commit that only exists in a fork under the name of the repository it was forked
 * from, so that a commit resolves there says nothing about whose it is. That a branch or a
 * tag of the repository points to it does. Its other refs do not: the head of a pull
 * request is one, and anyone can open a pull request.
 */
const refCommits = (repository: string, cache: Map<string, Set<string>>): Set<string> => {
  let commits = cache.get(repository);
  if (commits === undefined) {
    const listed = git(['ls-remote', '--heads', '--tags', `https://github.com/${repository}`]);
    commits = new Set(listed.split('\n').map((line) => line.split('\t')[0] ?? ''));
    cache.set(repository, commits);
  }
  return commits;
};

/**
 * Refuses a line that names a commit no tag or branch of an action's repository points to:
 * the version of an action is a commit, and not every commit is a release. A commit that is
 * named anywhere else than as the version of an action is refused too, because there is no
 * telling whose it is.
 */
const assertReleasedCommits = (file: string, patch: string, cache: Map<string, Set<string>>): void => {
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true;
    }
    if (!inHunk || !line.startsWith('+')) {
      continue;
    }
    const content = line.slice(1);
    const named = [...content.matchAll(COMMIT)];
    if (named.length === 0) {
      continue;
    }
    const [, repository, commit] = USES_COMMIT.exec(content) ?? [];
    if (repository === undefined || commit === undefined || 1 < named.length) {
      throw new Error(`${file} would name a commit where it cannot be told whose it is: elsewhere than as the version of an action, or more than one on a line.`);
    }
    if (!refCommits(repository, cache).has(commit.toLowerCase())) {
      throw new Error(`${file} would use ${repository} at ${commit}, which no tag or branch of that repository points to.`);
    }
  }
};

/** What the updates of a file are expected to change in it: the versions each moves from, and to. */
const expectedOf = (updates: Update[], file: string): Expected => {
  return updates.filter((update) => update.packageFile === file).map((update) => ({
    from: new Set([update.currentValue, update.currentDigest].flatMap((value) => versionsIn(value ?? ''))),
    to: new Set([update.newValue, update.newVersion, update.newDigest].flatMap((value) => versionsIn(value ?? ''))),
  }));
};

/**
 * Refuses commits that change a file under `.github/` in more than the versions its updates
 * move. GitHub runs the workflows of a branch as soon as it is pushed, with the secrets of
 * the repository, so what a session wrote there must not get that far unread. That a line
 * only differs in something that looks like a version is not enough: an address or a
 * condition can be written that way. The version has to be one of an update of that file.
 */
const assertWorkflowsKept = (start: string, head: string, updates: Update[]): void => {
  const cache = new Map<string, Set<string>>();
  for (const file of changedFiles(start, head)) {
    if (!file.startsWith('.github/')) {
      continue;
    }
    // Not a link or a submodule: what such an entry holds is a path or a commit, not lines.
    const mode = git(['--literal-pathspecs', 'ls-tree', head, '--', file]).split(/\s/)[0] ?? '';
    const patch = patchOf(start, head, file);
    if (!mode.startsWith('100') || !changesVersionsOnly(patch, expectedOf(updates, file))) {
      throw new Error(`The commit changes ${file} in more than the versions its updates name. A change like that to a file under .github/ is for a person to make.`);
    }
    assertReleasedCommits(file, patch, cache);
  }
};

/**
 * Whether the commits between two points are nothing but updates: lock files, and versions
 * in the files the updates are declared in.
 */
const onlyUpdates = (start: string, head: string, updates: Update[]): boolean => {
  const declared = new Set(updates.map((update) => update.packageFile));
  return changedFiles(start, head).every((file) => {
    return LOCK_FILES.has(path.basename(file)) || (declared.has(file) && changesVersionsOnly(patchOf(start, head, file)));
  });
};

/**
 * The description of a pull request. `summary` is the part that says what its updates
 * change, as summaries.ts writes it. What was found out about an isolated update follows it,
 * in the parts investigation.ts names, from the marker. `notes` is the text a description
 * from before those parts carried, which stays after the table.
 */
const renderBody = (marker: Marker, notes: string, summary: string): string => {
  const rows = marker.updates.map((update) => {
    const name = update.sourceUrl === null ? update.depName : `[${update.depName}](${update.sourceUrl})`;
    return `| ${name} | ${describeChange(update, (version) => `\`${version}\``)} | ${update.updateType} | \`${update.packageFile}\` |`;
  });
  const merging = marker.automerge
    ? 'It merges on its own once its checks pass, as the Renovate configuration lets its group: the change that makes it pass was judged fit for that when it was made.'
    : 'It does not merge on its own.';
  let introduction = `This pull request updates ${marker.updates.length === 1 ? 'one dependency' : `${marker.updates.length} dependencies`}.`;
  if (marker.kind === 'isolated') {
    // One hold can take several dependencies that state the same thing.
    const several = 1 < new Set(marker.updates.map((update) => update.depName)).size;
    const heldBack = several
      ? 'These updates were held back when the updates of their group were reviewed, so they were taken out of the group for a person to decide about: the reason is below.'
      : 'This update was held back when the updates of its group were reviewed, so it was taken out of the group for a person to decide about: the reason is below.';
    // The other kind of hold waits for nothing but a change to the code, which the `fix` skill makes.
    const toFix = several
      ? 'These updates were held back when the updates of their group were reviewed, because the code of this repository has to change with them: what was found is below. The `fix` skill of this plugin makes that change in a commit of its own, where it is set up to run, for a person to review.'
      : 'This update was held back when the updates of its group were reviewed, because the code of this repository has to change with it: what was found is below. The `fix` skill of this plugin makes that change in a commit of its own, where it is set up to run, for a person to review.';
    // Once that change is made, the description says what it was, and no longer that it is to come.
    const wasFixed = several
      ? 'These updates were held back when the updates of their group were reviewed, because the code of this repository has to change with them. The `fix` skill of this plugin made that change in a commit of its own, for a person to review: what broke and what was changed is below.'
      : 'This update was held back when the updates of its group were reviewed, because the code of this repository has to change with it. The `fix` skill of this plugin made that change in a commit of its own, for a person to review: what broke and what was changed is below.';
    const waitsForChange = investigationOf(marker.investigation)?.kind === 'fix' ? wasFixed : toFix;
    introduction = marker.held === true
      ? `${marker.needsFix === true ? waitsForChange : heldBack} ${merging} It is not moved to newer versions.`
      : `This update did not pass the checks together with the other updates of its group, so it was taken out of the group. ${merging} It is not moved to newer versions.`;
  }
  const investigation = investigationBlock(investigationOf(marker.investigation));
  const footer = marker.kind === 'group'
    ? 'The branch is rebuilt when the updates of the group change. A commit pushed to it by someone else stops that.'
    : 'While this pull request is open, the dependency stays out of its group. Closing it without merging keeps this version out for good. The branch is rebuilt when it conflicts with the base branch. A commit pushed to it by someone else stops that.';

  return [
    introduction,
    // Before the table: what a reader comes for, and the link to the page, which a long table would push out of sight.
    ...(summary === '' ? [] : [summary]),
    // What was found out about an isolated update comes before its table too: it is what the reader decides from.
    ...(investigation === '' ? [] : [investigation]),
    ['| Package | Change | Type | File |', '|---|---|---|---|', ...rows].join('\n'),
    ...(notes === '' ? [] : [notes]),
    `${FOOTER_START} from the Renovate configuration of this repository. ${footer}</sub>`,
    '',
  ].join('\n\n');
};

/**
 * Adds the labels through the API for issues, which creates a label the repository does
 * not have yet. It is how the labels of a Renovate configuration come to exist when
 * Renovate opens the pull requests, and `gh pr edit` would refuse them instead.
 */
const addLabels = (number: number, labels: string[], warnings: string[]): void => {
  if (labels.length === 0) {
    return;
  }
  const result = run('gh', ['api', '--method', 'POST', `repos/{owner}/{repo}/issues/${number}/labels`, ...labels.flatMap((label) => ['-f', `labels[]=${label}`])]);
  if (result.status !== 0) {
    warnings.push(`The labels ${labels.map((label) => `"${label}"`).join(', ')} could not be added: ${result.stderr.trim() || result.stdout.trim()}`);
  }
};

let allowedMergeMethod: string | undefined;

/** The way of merging the repository allows, in the order Renovate prefers them. Asked once for a run. */
const mergeMethod = (): string => {
  if (allowedMergeMethod === undefined) {
    const allowed = ghJson<{ squashMergeAllowed: boolean; mergeCommitAllowed: boolean }>(
      ['repo', 'view', '--json', 'squashMergeAllowed,mergeCommitAllowed'],
    );
    if (allowed.squashMergeAllowed) {
      allowedMergeMethod = 'SQUASH';
    } else {
      allowedMergeMethod = allowed.mergeCommitAllowed ? 'MERGE' : 'REBASE';
    }
  }
  return allowedMergeMethod;
};

const ENABLE_AUTOMERGE = `
  mutation($id: ID!, $method: PullRequestMergeMethod!) {
    enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) { clientMutationId }
  }
`;

/**
 * Asks GitHub to merge the pull request once its required checks pass. Not with
 * `gh pr merge --auto`: that merges at once when nothing is required of the pull request,
 * before a single check has run. GitHub itself refuses in that case, which leaves the pull
 * request open with a warning.
 */
const enableAutomerge = (pullRequest: PullRequest, warnings: string[]): boolean => {
  const result = run('gh', ['api', 'graphql', '-f', `query=${ENABLE_AUTOMERGE}`, '-f', `id=${pullRequest.id}`, '-f', `method=${mergeMethod()}`]);
  if (result.status !== 0) {
    warnings.push(`Merging on its own could not be turned on, so the pull request waits for a person: ${(result.stderr.trim() || result.stdout.trim())}`);
  }
  return result.status === 0;
};

/**
 * Puts a branch back to what it was before a push of this script, when the step that
 * records the push failed. Left as it is, the branch would hold a commit no marker names,
 * and every later run would take it for someone else's and leave it alone.
 */
const undoPush = (branch: string, pushed: string, previous: string | null): string => {
  const result = run('git', [
    'push',
    '--quiet',
    `--force-with-lease=refs/heads/${branch}:${pushed}`,
    'origin',
    previous === null ? `:refs/heads/${branch}` : `${previous}:refs/heads/${branch}`,
  ]);
  return result.status === 0
    ? `The branch ${branch} was put back to what it was.`
    : `The branch ${branch} could not be put back either, and has to be ${previous === null ? 'deleted' : `reset to ${previous}`} by hand: ${result.stderr.trim()}`;
};

/** Runs the step that records a push on GitHub, and takes the push back when it fails. */
const recorded = <T>(branch: string, pushed: string, previous: string | null, step: () => T): T => {
  try {
    return step();
  } catch (error) {
    throw new Error(`${errorMessage(error)}\n${undoPush(branch, pushed, previous)}`, { cause: error });
  }
};

const disableAutomerge = (pullRequest: PullRequest, warnings: string[]): void => {
  if (pullRequest.autoMergeRequest === null || pullRequest.autoMergeRequest === undefined) {
    return;
  }
  const result = run('gh', ['pr', 'merge', String(pullRequest.number), '--disable-auto']);
  if (result.status !== 0) {
    warnings.push(`Merging on its own could not be turned off: ${result.stderr.trim()}`);
  }
};

const comment = (number: number, body: string): void => {
  gh(['pr', 'comment', String(number), '--body-file', '-'], body);
};

/**
 * Why a branch that exists without an open pull request may not be replaced, or null when
 * it may: what is on it is what this plugin pushed for a pull request that is closed now.
 */
const whyNotReplaceable = (context: Context, branch: string, head: string): string | null => {
  const earlier = ghJson<{ number: number; state: string; body: string; author: Author; headRefOid: string; isCrossRepository: boolean }[]>(
    ['pr', 'list', '--head', branch, '--state', 'all', '--limit', '30', '--json', 'number,state,body,author,headRefOid,isCrossRepository'],
  );
  if (earlier.some((pullRequest) => pullRequest.state === 'OPEN')) {
    return 'A pull request was opened from the branch since the session began.';
  }
  // Not one from a fork: its branch only shares the name. And not one of someone else: anyone can write a marker.
  const own = earlier.some((pullRequest) => {
    return isOwn(context, pullRequest) && decodeMarker(pullRequest.body) !== null && pullRequest.headRefOid === head;
  });
  return own ? null : 'The branch exists and was not pushed by this plugin.';
};

/**
 * Why a newly isolated pull request does not merge on its own, or null when it may. The
 * configuration decides, as it does for a group: the pull request the dependency is taken
 * out of is the one this run was started for, as GitHub has it, where this plugin wrote
 * down whether its group merges on its own. That the updates are ones of that group was
 * checked before the commits were built.
 */
const whyIsolatedWaits = (context: Context, action: OpenAction): string | null => {
  if (context.about === null || action.pullRequest !== null) {
    return 'only a pull request that a fix newly opens for a dependency of a group can';
  }
  // Read again: an action before this one may have handed the group over, which turns its merging off.
  const { marker } = context.about;
  const group = fetchPullRequest(context.about.pullRequest.number);
  if (group.state !== 'OPEN' || marker.kind !== 'group' || marker.head !== group.headRefOid) {
    return `#${group.number} is not an open group that ${context.publisher} opened, as it was pushed`;
  }
  if (!marker.automerge) {
    return `the Renovate configuration does not let the group of #${group.number} merge on its own`;
  }
  // The marker is what the configuration asked for. GitHub has to be set to merge the group
  // as well: where it is not, nothing of the group merges on its own in this repository.
  if (group.autoMergeRequest === null || group.autoMergeRequest === undefined) {
    return `GitHub is not set to merge the group of #${group.number} on its own`;
  }
  return null;
};

const open = (context: Context, action: OpenAction): Outcome => {
  const { session, dryRun } = context;
  const branch = assertBranchName(action.branch, context);
  const title = assertText(action.title, 'title');
  if (!Array.isArray(action.updates) || action.updates.length === 0 || !action.updates.every((update) => isUpdate(update))) {
    throw new Error('The action has no valid list of updates.');
  }
  if (action.kind !== 'group' && action.kind !== 'isolated') {
    throw new Error('The action has no valid kind.');
  }
  let labels = Array.isArray(action.labels) ? action.labels.filter((label) => typeof label === 'string') : [];
  let { updates } = action;
  const files = actionFiles(context.directory, action.id);
  const warnings: string[] = [];

  // A session that fixes is prepared next to the code of a dependency. What it opens is held
  // to the pull request it is about, as GitHub has it: its updates, its labels, and the
  // part of its branch name that the branches of the repository share.
  if (context.about !== null) {
    const about = context.about.marker;
    const known = new Map(about.updates.map((update) => [updateKey(update), update]));
    updates = action.updates.flatMap((update) => known.get(updateKey(update)) ?? []);
    // The name decide.ts gives the branch: what the branches of the repository share, then
    // the dependency. The shared part alone is nothing when their names have no slash.
    const prefix = branchPrefix(about.branch);
    if (updates.length !== action.updates.length || !updates.some((update) => branch.startsWith(`${prefix}${slug(update.depName)}-`))) {
      throw new Error(`The action is not one for updates of #${context.about.pullRequest.number}, on a branch named for its dependency like the branches of this plugin.`);
    }
    labels = labels.filter((label) => about.labels.includes(label));
  }

  // What the branch holds now, and whether it may be replaced.
  const current = remoteHead(branch);
  let existing: PullRequest | null = null;
  // Only the review of an `update` session holds an update back. A pull request that is
  // rebuilt stays what it was.
  let held = context.about === null && action.kind === 'isolated' && action.held === true;
  let needsFix = held && action.needsFix === true;
  if (action.pullRequest === null) {
    const reason = current === null ? null : whyNotReplaceable(context, branch, current);
    if (reason !== null) {
      throw new Skip(reason);
    }
  } else {
    const own = ownPullRequest(context, action.pullRequest);
    existing = own.pullRequest;
    held = held || (action.kind === 'isolated' && own.marker.held === true);
    needsFix = needsFix || (held && own.marker.needsFix === true);
    if (existing.headRefName !== branch) {
      throw new Skip(`#${existing.number} is not a pull request from the branch ${branch}.`);
    }
    if (own.marker.kind !== action.kind || own.marker.head !== existing.headRefOid || current !== existing.headRefOid) {
      throw new Skip(`Someone else pushed to #${existing.number}, or it is of another kind than the action, so its branch is not replaced.`);
    }
  }

  const commits = [{ patch: files.patch, message: title }];
  if (existsSync(files.fixPatch)) {
    if (action.kind === 'group') {
      throw new Error('A group may not carry changes besides its updates.');
    }
    commits.push({ patch: files.fixPatch, message: withSemanticPrefix(assertText(action.fixMessage, 'message for its fix'), title) });
  }
  const head = buildCommits(session.baseSha, commits);
  assertWorkflowsKept(session.baseSha, head, updates);

  // A group of an `update` session may merge on its own when its commit is nothing but its
  // updates. An isolated pull request may when the configuration lets its group, and the
  // session that fixed it asks for it.
  let automerge = context.automerge && action.automerge === true && (action.kind === 'isolated' || session.kind === 'update');
  if (automerge && action.kind === 'group' && !onlyUpdates(session.baseSha, head, updates)) {
    automerge = false;
    warnings.push('The commit changes more than lock files and the versions in the files of its updates, so the pull request does not merge on its own.');
  }
  if (automerge && action.kind === 'isolated') {
    let reason: string | null;
    try {
      reason = commits.length === 1 ? 'it holds no fix' : whyIsolatedWaits(context, action);
      // The commit of the update is held to what a group is held to. Only the fix rests on the session.
      if (reason === null && !onlyUpdates(session.baseSha, `${head}~1`, updates)) {
        reason = 'its first commit changes more than lock files and the versions in the files of its updates';
      }
    } catch (error) {
      // The pull request is opened all the same: only whether it waits was asked.
      reason = `whether it may could not be checked (${errorMessage(error)})`;
    }
    if (reason !== null) {
      automerge = false;
      warnings.push(`The pull request was asked to merge on its own, but waits for a person: ${reason}.`);
    }
  }

  if (dryRun) {
    const change = existing === null ? 'create a pull request' : `update #${existing.number}`;
    return outcome(action, 'done', `Would push ${head} to ${branch} and ${change} titled "${title}"${automerge ? ', merging on its own' : ''}.`, { warnings });
  }

  // The branch is only replaced when it still holds what was read above.
  const lease = current === null ? [] : [`--force-with-lease=refs/heads/${branch}:${current}`];
  git(['push', '--quiet', ...lease, 'origin', `${head}:refs/heads/${branch}`]);

  // What was found out about the update of an isolated pull request, as the session says it: taken part by part, and written as text.
  const found: Investigation | null = action.kind === 'isolated' ? investigationOf(action.investigation) : null;
  const marker: Marker = {
    version: 1,
    kind: action.kind,
    branch,
    title,
    labels,
    automerge,
    updates: updates,
    head,
    // What a later run reads to tell which updates of the group were looked at before.
    ...(action.kind === 'group' && action.review?.done === true ? { reviewed: true, summarised: true } : {}),
    ...(held ? { held: true } : {}),
    ...(needsFix ? { needsFix: true } : {}),
    ...(found === null ? {} : { investigation: found }),
  };
  // The text a description from before the parts carried stays, where the session writes nothing in its place.
  const notes = readNotes(context, action.id) || (existing === null ? '' : notesOf(existing.body));
  // What the updates change, as the session says their review found it. The description
  // shows a line for each, and the marker keeps the rest for the run that rebuilds this.
  const summaries = boundSummaries(action.summaries, updates);
  // The page of the action, when report.ts wrote one: it goes by the updates as the session
  // names them, so an artifact of that name is the page only when those have a summary too.
  const report = boundSummaries(action.summaries, action.updates).length === 0 ? null : context.reports.get(reportName(action.id)) ?? null;
  const describe = (kept: Summary[]): string => {
    const whole: Marker = { ...marker, ...(kept.length === 0 ? {} : { summaries: kept }) };
    return withMarker(renderBody(whole, notes, summaryBlock(updates, summaries, report)), whole);
  };
  const body = describe(fittingSummaries(summaries, describe));
  let pullRequest: PullRequest;
  if (existing === null) {
    const url = recorded(branch, head, current, () => {
      return gh(['pr', 'create', '--head', branch, '--base', session.baseRef, '--title', title, '--body-file', '-'], body);
    });
    pullRequest = ghJson<PullRequest>(['pr', 'view', url, '--json', PULL_REQUEST_FIELDS]);
  } else {
    const { number } = existing;
    recorded(branch, head, current, () => gh(['pr', 'edit', String(number), '--title', title, '--body-file', '-'], body));
    pullRequest = existing;
  }

  addLabels(pullRequest.number, labels, warnings);
  if (existing !== null && action.kind === 'isolated') {
    // The commits a reviewer may have read are gone from the branch, so say what replaced them.
    comment(pullRequest.number, [
      'This pull request conflicted with the base branch, so its branch was rebuilt on it. The update was applied again.',
      ...(commits.length === 1 ? [] : ['The changes that make the update pass were put back as they were.']),
    ].join(' '));
  }

  // The marker keeps what the configuration asks for. Whether GitHub took it is only reported.
  const merging = automerge && enableAutomerge(pullRequest, warnings);
  if (!automerge) {
    disableAutomerge(pullRequest, warnings);
  }

  const change = existing === null ? 'Created' : 'Rebuilt';
  return outcome(action, 'done', `${change} #${pullRequest.number} "${title}" with ${updates.length} update(s)${merging ? ', merging on its own' : ''}.`, { url: pullRequest.url, warnings });
};

/**
 * The description of an isolated pull request that no longer merges on its own, at a new
 * head. One that was opened to merge on its own says so, which stops being true when a
 * further fix is pushed or it is handed to a person.
 */
const waitingBody = (pullRequest: PullRequest, marker: Marker, head: string): string => {
  const next: Marker = { ...marker, head, automerge: false };
  return marker.kind === 'isolated' && marker.automerge
    ? withMarker(renderBody(next, notesOf(pullRequest.body), summaryBlockOf(pullRequest.body)), next)
    : withMarker(pullRequest.body, { ...marker, head });
};

/**
 * The description of an isolated pull request a fix is pushed to. Where the fix says what
 * broke and what was changed, in parts, the description says that from then on in place of
 * what it said before: a reader decides from how the pull request is, not from how it was.
 */
const fixedBody = (pullRequest: PullRequest, marker: Marker, head: string, investigation: Investigation | null): string => {
  if (investigation === null) {
    return waitingBody(pullRequest, marker, head);
  }
  const next: Marker = { ...marker, head, automerge: false, investigation };
  return withMarker(renderBody(next, notesOf(pullRequest.body), summaryBlockOf(pullRequest.body)), next);
};

const fix = (context: Context, action: FixAction): Outcome => {
  const { pullRequest, marker } = ownPullRequest(context, action.pullRequest);
  const files = actionFiles(context.directory, action.id);
  const warnings: string[] = [];
  if (marker.kind !== 'isolated') {
    throw new Skip(`#${pullRequest.number} is not an isolated pull request, and a fix only goes to one.`);
  }
  if (pullRequest.headRefOid !== action.head || marker.head !== action.head) {
    throw new Skip(`#${pullRequest.number} has changed since the fix was written, so the fix is not pushed.`);
  }

  const message = withSemanticPrefix(assertText(action.fixMessage, 'message for its fix'), marker.title);
  const head = buildCommits(action.head, [{ patch: files.fixPatch, message }]);
  // A further commit changes nothing there that the update did not: the versions are the same ones.
  assertWorkflowsKept(action.head, head, marker.updates);
  if (context.dryRun) {
    return outcome(action, 'done', `Would push the fix ${head} to #${pullRequest.number}.`);
  }

  // Before the push: a fix must never be merged by a setting that was meant for the update alone.
  disableAutomerge(pullRequest, warnings);
  git(['push', '--quiet', 'origin', `${head}:refs/heads/${pullRequest.headRefName}`]);
  // Only what a fix says: the parts of a hold are not what a fix action holds.
  const found = investigationOf(action.investigation);
  const investigation = found?.kind === 'fix' ? found : null;
  recorded(pullRequest.headRefName, head, action.head, () => {
    return gh(['pr', 'edit', String(pullRequest.number), '--body-file', '-'], fixedBody(pullRequest, marker, head, investigation));
  });
  const said = investigation === null ? readNotes(context, action.id) : investigationMarkdown(investigation);
  comment(pullRequest.number, [said || `Pushed a fix: ${message}`, COMMENT_MARKERS.fix].join('\n\n'));

  return outcome(action, 'done', `Pushed a fix to #${pullRequest.number}.`, { url: pullRequest.url, warnings });
};

const rebase = (context: Context, action: RebaseAction): Outcome => {
  const { pullRequest, marker } = ownPullRequest(context, action.pullRequest);
  if (pullRequest.headRefOid !== action.head || marker.head !== action.head) {
    throw new Skip(`#${pullRequest.number} has changed since the session began.`);
  }

  git(['fetch', '--quiet', 'origin', pullRequest.headRefName]);
  const commits = git(['rev-list', '--reverse', action.head, '--not', context.baseHead]).split('\n').filter((commit) => commit !== '');
  const head = inWorktree(context.baseHead, (worktree) => {
    const picked = run('git', ['cherry-pick', '--allow-empty', ...commits], { cwd: worktree });
    return picked.status === 0 ? git(['rev-parse', 'HEAD'], worktree) : null;
  });
  if (head === null) {
    throw new Skip(`The commits of #${pullRequest.number} do not apply to the base branch any more. The next run rebuilds the branch.`);
  }
  if (context.dryRun) {
    return outcome(action, 'done', `Would move #${pullRequest.number} onto the base branch.`);
  }

  git(['push', '--quiet', `--force-with-lease=refs/heads/${pullRequest.headRefName}:${action.head}`, 'origin', `${head}:refs/heads/${pullRequest.headRefName}`]);
  recorded(pullRequest.headRefName, head, action.head, () => {
    return gh(['pr', 'edit', String(pullRequest.number), '--body-file', '-'], withMarker(pullRequest.body, { ...marker, head }));
  });
  return outcome(action, 'done', `Moved #${pullRequest.number} onto the base branch.`, { url: pullRequest.url });
};

const close = (context: Context, action: CloseAction): Outcome => {
  const { pullRequest, marker } = ownPullRequest(context, action.pullRequest);
  if (marker.head !== pullRequest.headRefOid) {
    throw new Skip(`#${pullRequest.number} no longer holds what this plugin pushed, so it is not closed.`);
  }
  const reason = assertText(action.reason, 'reason');
  if (context.dryRun) {
    return outcome(action, 'done', `Would close #${pullRequest.number}: ${reason}`);
  }

  gh(['pr', 'close', String(pullRequest.number), '--comment', reason]);
  const warnings: string[] = [];
  const deleted = run('git', ['push', '--quiet', `--force-with-lease=refs/heads/${pullRequest.headRefName}:${pullRequest.headRefOid}`, 'origin', `:refs/heads/${pullRequest.headRefName}`]);
  if (deleted.status !== 0) {
    warnings.push(`The branch ${pullRequest.headRefName} could not be deleted: ${deleted.stderr.trim()}`);
  }
  return outcome(action, 'done', `Closed #${pullRequest.number}: ${reason}`, { url: pullRequest.url, warnings });
};

const rerun = (context: Context, action: RerunAction): Outcome => {
  const { pullRequest } = ownPullRequest(context, action.pullRequest);
  // Only runs of the commit the pull request is at: the ids come from the session.
  const runs = (Array.isArray(action.runs) ? action.runs.map((id) => assertNumber(id)) : []).filter((id) => {
    const viewed = run('gh', ['run', 'view', String(id), '--json', 'headSha', '--jq', '.headSha']);
    return viewed.status === 0 && viewed.stdout.trim() === pullRequest.headRefOid;
  });
  if (runs.length === 0) {
    throw new Skip(`None of the workflow runs is one of the commit #${pullRequest.number} is at.`);
  }
  if (context.dryRun) {
    return outcome(action, 'done', `Would run the failed jobs of ${runs.length} workflow run(s) of #${pullRequest.number} again.`);
  }

  for (const id of runs) {
    gh(['run', 'rerun', String(id), '--failed']);
  }
  comment(pullRequest.number, [
    readNotes(context, action.id) || 'The failure does not look related to the updates, so the failed jobs are run once more.',
    COMMENT_MARKERS.rerun(pullRequest.headRefOid),
  ].join('\n\n'));
  return outcome(action, 'done', `Ran the failed jobs of #${pullRequest.number} again.`, { url: pullRequest.url });
};

const handOver = (context: Context, action: CommentAction): Outcome => {
  const { pullRequest, marker } = ownPullRequest(context, action.pullRequest);
  const notes = readNotes(context, action.id);
  if (notes === '') {
    throw new Error('There are no notes to post. Write what was found to the notes file of the action.');
  }
  if (context.dryRun) {
    return outcome(action, 'done', `Would hand #${pullRequest.number} over with a comment.`);
  }

  const warnings: string[] = [];
  disableAutomerge(pullRequest, warnings);
  if (marker.kind === 'isolated' && marker.automerge) {
    gh(['pr', 'edit', String(pullRequest.number), '--body-file', '-'], waitingBody(pullRequest, marker, marker.head));
  }
  comment(pullRequest.number, [notes, COMMENT_MARKERS.handOver(pullRequest.headRefOid)].join('\n\n'));
  return outcome(action, 'done', `Handed #${pullRequest.number} over with a comment.`, { url: pullRequest.url, warnings });
};

/**
 * Whether an action is one a `fix` session can hold: a new isolated pull request, or
 * something done to the pull request the session is about. Anything else, such as closing
 * or rebuilding another pull request, is what an `update` session does.
 */
const belongsToFix = (action: Action, number: number): boolean => {
  if (action.type === 'open') {
    return action.kind === 'isolated' && action.pullRequest === null;
  }
  return (action.type === 'fix' || action.type === 'rerun' || action.type === 'comment') && action.pullRequest === number;
};

const publish = (context: Context, action: Action): Outcome => {
  switch (action.type) {
    case 'open': {
      return open(context, action);
    }
    case 'fix': {
      return fix(context, action);
    }
    case 'rebase': {
      return rebase(context, action);
    }
    case 'close': {
      return close(context, action);
    }
    case 'rerun': {
      return rerun(context, action);
    }
    case 'comment': {
      return handOver(context, action);
    }
    default: {
      throw new Error('The action is of a type this script does not know.');
    }
  }
};

/**
 * The isolated pull requests a `fix` session opened in this run: each took updates out of
 * the pull request the session is about. An `update` session opens isolated pull requests
 * too, when it rebuilds one, and that takes nothing out of a group.
 */
const isolatedByFix = (context: Context, outcomes: Outcome[]): OpenAction[] => {
  if (context.dryRun || context.about === null) {
    return [];
  }
  return context.session.actions.filter((action): action is OpenAction => {
    return action.type === 'open' && action.kind === 'isolated'
      && outcomes.some((outcome) => outcome.action === action.id && outcome.result === 'done' && outcome.url !== undefined);
  });
};

/**
 * Says on the group a `fix` session was about which of its updates were taken out, and
 * where to. The group itself is rebuilt without them by the next `update` run, which
 * finds the isolated pull requests open.
 */
const reportIsolation = (context: Context, outcomes: Outcome[]): void => {
  const isolated = isolatedByFix(context, outcomes);
  if (context.about === null || isolated.length === 0) {
    return;
  }
  // Which pull request, and whether it is a group, is not for the session to say.
  const { pullRequest: source, marker } = context.about;
  if (source.state !== 'OPEN' || marker.kind !== 'group') {
    return;
  }
  const lines = isolated.map((action) => {
    const url = outcomes.find((outcome) => outcome.action === action.id)?.url ?? '';
    const names = [...new Set(action.updates.map((update) => `${update.depName} ${displayTarget(update)}`))].join(', ');
    return `- ${names}: ${url}`;
  });
  comment(source.number, [
    'These updates did not pass the checks, so each was moved to a pull request of its own:',
    lines.join('\n'),
    'This pull request is rebuilt without them the next time the dependencies are updated.',
    COMMENT_MARKERS.isolate(source.headRefOid),
  ].join('\n\n'));
};

/**
 * The addresses of the artifacts of a workflow run, by their names, from the file a
 * workflow wrote GitHub's list of them to. The list comes in one page or in several.
 *
 * An address is written into descriptions as the place to read about the updates, so it is
 * not taken from the file: it is made here, for this repository, from the two numbers.
 */
const reportsOf = (file: string | undefined, repositoryUrl: string): Map<string, string> => {
  const reports = new Map<string, string>();
  if (file === undefined || file === '') {
    return reports;
  }
  if (!existsSync(file)) {
    process.stderr.write(`There is no file ${file}, so no pull request links to a page of its updates.\n`);
    return reports;
  }
  let listed: unknown;
  try {
    listed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`--reports takes the artifacts of the workflow run as GitHub lists them, and ${file} is not JSON.`);
  }
  const isNumber = (value: unknown): value is number => Number.isSafeInteger(value) && 0 < (value as number);
  const newest = new Map<string, number>();
  for (const part of Array.isArray(listed) ? listed : [listed]) {
    if (!isRecord(part) || !Array.isArray(part['artifacts'])) {
      throw new Error(`--reports takes the artifacts of the workflow run as GitHub lists them, and ${file} holds no list under "artifacts".`);
    }
    for (const artifact of part['artifacts']) {
      const workflowRun = isRecord(artifact) ? artifact['workflow_run'] : null;
      if (!isRecord(artifact) || typeof artifact['name'] !== 'string' || !isNumber(artifact['id']) || !isRecord(workflowRun) || !isNumber(workflowRun['id'])) {
        throw new Error(`--reports takes the artifacts of the workflow run as GitHub lists them, and an entry of ${file} lacks its name, its id or the id of its run.`);
      }
      // Of two with one name, the later one: a job that ran again uploaded its page again.
      if (artifact['expired'] !== true && (newest.get(artifact['name']) ?? 0) < artifact['id']) {
        newest.set(artifact['name'], artifact['id']);
        reports.set(artifact['name'], `${repositoryUrl}/actions/runs/${workflowRun['id']}/artifacts/${artifact['id']}`);
      }
    }
  }
  return reports;
};

const main = (): number => {
  const { values, positionals } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      'no-automerge': { type: 'boolean', default: false },
      'base': { type: 'string' },
      'pull-request': { type: 'string' },
      'reports': { type: 'string' },
    },
    allowPositionals: true,
  });
  const [target] = positionals;

  try {
    if (target === undefined) {
      throw new Error('Usage: node publish.ts <session directory> [--pull-request <number, URL or branch>] [--dry-run] [--no-automerge] [--base <branch>] [--reports <file>]');
    }
    const directory = path.resolve(target);
    const session = readSession(directory);
    const dryRun = values['dry-run'];
    const repository = currentRepository();
    if (repository.name !== session.repository) {
      throw new Error(`The session is of ${session.repository}, but this directory is a clone of ${repository.name}.`);
    }
    const reports = reportsOf(values.reports, repository.url);
    if (run('git', ['config', 'user.name']).stdout.trim() === '' || run('git', ['config', 'user.email']).stdout.trim() === '') {
      throw new Error('git has no user.name or user.email to commit with. Set both, for example to the identity of the GitHub App that pushes.');
    }
    // Both are passed to git, which would read a value that starts with a dash as an option.
    if (typeof session.baseRef !== 'string' || run('git', ['check-ref-format', '--branch', session.baseRef]).status !== 0) {
      throw new Error('The session names no valid base branch.');
    }
    if (typeof session.baseSha !== 'string' || !/^[0-9a-f]{40,64}$/.test(session.baseSha)) {
      throw new Error('The session names no commit it began on.');
    }
    // Not from the session: it would otherwise choose which branch its pull requests go into.
    const expectedBase = values.base ?? repository.defaultBranch;
    if (session.baseRef !== expectedBase) {
      throw new Error(`The session is for the base branch ${session.baseRef}, but this run publishes to ${expectedBase}. Pass --base when another branch than the default one is meant.`);
    }
    // Whose pull requests are this plugin's own: those of the account this run writes as.
    // A session that took another account's for its own was planned without knowing them.
    const publisher = tokenAccount();
    if (session.author !== publisher) {
      throw new Error(`The session was prepared for the pull requests of ${String(session.author)}, but this run publishes as ${publisher}. Name ${publisher} in DEPENDENCY_UPDATER_AUTHOR where the session is prepared.`);
    }
    // Not from the session either: it would otherwise choose what it is held to. A session
    // of the `fix` skill is prepared next to code of the dependencies, and is the fix of one
    // pull request, which whoever starts this script names.
    const named = values['pull-request'];
    let about: Context['about'] = null;
    if (named === undefined) {
      if (session.kind !== 'update' || (session.pullRequest ?? null) !== null) {
        throw new Error('The session is not one of the `update` skill. Name the pull request a `fix` session is about with --pull-request.');
      }
    } else {
      if (session.kind !== 'fix') {
        throw new Error('--pull-request names the pull request a session of the `fix` skill is about, and this session is not one.');
      }
      const found = findNamedPullRequest(named, expectedBase);
      if (!new URL(found.url).pathname.toLowerCase().startsWith(`/${repository.name.toLowerCase()}/`) || session.pullRequest?.number !== found.number) {
        throw new Error(`The session is not about ${found.url}, which is the pull request this run was started for.`);
      }
      const pullRequest = fetchPullRequest(found.number);
      const marker = decodeMarker(pullRequest.body);
      if (pullRequest.isCrossRepository || !isOpenedBy(pullRequest, publisher) || marker === null) {
        throw new Error(`${found.url} is not a pull request that ${publisher} opened with this plugin, so there is nothing of this plugin to fix in it.`);
      }
      about = { pullRequest, marker };
    }
    git(['fetch', '--quiet', 'origin', session.baseRef]);
    const context: Context = {
      directory,
      session,
      dryRun,
      baseHead: git(['rev-parse', 'FETCH_HEAD']),
      defaultBranch: repository.defaultBranch,
      automerge: !values['no-automerge'],
      about,
      publisher,
      reports,
    };
    if (run('git', ['cat-file', '-e', `${session.baseSha}^{commit}`]).status !== 0) {
      throw new Error(`The commit ${session.baseSha} the session began on is not in this clone. Fetch the whole history of ${session.baseRef}.`);
    }
    if (run('git', ['merge-base', '--is-ancestor', session.baseSha, context.baseHead]).status !== 0) {
      throw new Error(`The commit ${session.baseSha} the session began on is not part of ${session.baseRef}.`);
    }
    // The branches are built on that commit, and its workflows run when they are pushed. An
    // earlier commit of the base branch may hold workflows that were changed for a reason.
    if (run('git', ['diff', '--quiet', session.baseSha, context.baseHead, '--', '.github']).status !== 0) {
      throw new Error(`The files under .github/ of ${session.baseRef} are no longer what they were at ${session.baseSha}, where the session began. Start the session again.`);
    }

    const outcomes: Outcome[] = [];
    for (const action of session.actions) {
      if (action.status === 'pending') {
        // Whoever prepared the session stopped before this action, so the session is not what was planned.
        outcomes.push(outcome(action, 'failed', 'The action was neither prepared nor given up.'));
        continue;
      }
      if (action.status !== 'prepared') {
        outcomes.push(outcome(action, 'skipped', action.note ?? `The action is ${action.status}.`));
        continue;
      }
      if (about !== null && !belongsToFix(action, about.pullRequest.number)) {
        outcomes.push(outcome(action, 'failed', `The action is not one that the fix of #${about.pullRequest.number} can hold.`));
        continue;
      }
      try {
        outcomes.push(publish(context, action));
      } catch (error) {
        outcomes.push(outcome(action, error instanceof Skip ? 'skipped' : 'failed', errorMessage(error)));
      }
    }
    // A group is what the `update` skill builds, so a workflow that fixes starts it when a
    // dependency left its group, and has no reason to after anything else a fix does.
    setOutput('update-needed', String(0 < isolatedByFix(context, outcomes).length));
    try {
      reportIsolation(context, outcomes);
    } catch (error) {
      // What was published is still reported below: only the comment that points to it is missing.
      process.stderr.write(`The pull request the fix is about could not be told where its updates went: ${errorMessage(error)}\n`);
    }

    const count = (result: Outcome['result']): number => outcomes.filter((outcome) => outcome.result === result).length;
    process.stdout.write(`${JSON.stringify({ dryRun, publisher, outcomes }, null, 2)}\n`);
    process.stdout.write(`Published: ${count('done')} done, ${count('skipped')} skipped, ${count('failed')} failed${dryRun ? ' (dry run)' : ''}\n`);

    // How stop-hook.ts tells that a session was started and not published yet: the directory
    // is there, without this file. A session with a failure is kept for whoever looks into it.
    if (!dryRun && session.publish === 'skill') {
      if (count('failed') === 0) {
        rmSync(directory, { recursive: true, force: true });
        run('git', ['worktree', 'prune']);
      } else {
        try {
          // Created and never opened: the session wrote the directory, and a link in it is not followed.
          writeFileSync(path.join(directory, PUBLISHED_FILE_NAME), '', { flag: 'wx' });
        } catch {
          // It is there from an earlier run.
        }
      }
    }
    return count('failed') === 0 ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

process.exitCode = main();
