/**
 * Publishes a run: turns the patches of its pull request directories into commits, pushes
 * them, and creates, updates or closes the pull requests. This is the only script of the
 * plugin that changes anything on GitHub, and it runs no code of the repository or of its
 * dependencies, so it can run in a job of its own that holds the token to write with.
 *
 * Usage: node publish.ts [--pull-request <number, URL or branch>] [--dry-run] [--no-automerge] [--base <branch>] [--branch-prefix <prefix>]
 *
 * - `--pull-request` names the pull request a `fix` run is about. It is required for a
 *   `fix` run, and a run of the other kind is refused with it.
 * - `--dry-run` builds the commits, which shows that the patches apply, and prints what
 *   would be done. Nothing is pushed and nothing on GitHub is changed. The description of
 *   each pull request, and its page, are left to read next to the data.
 * - `--no-automerge` keeps every pull request of the run from merging on its own.
 * - `--base` names the base branch, when it is not the default branch of the repository.
 * - `--branch-prefix` names what the branches of this plugin start with, when it cannot be
 *   read from the Renovate configuration of the repository (a preset sets it, for example).
 *
 * A pull request an `update` run opens or rebuilds gets a page that says what its updates
 * change, as an artifact of the pull request (GitHub shows it on the Artifacts tab), and its
 * description links to it. The page is written here, from the template of this plugin.
 *
 * The data may come from a job that ran code of the dependencies it updates, so it is not
 * taken at its word. What it may do is decided from the options of this script, from GitHub
 * and from the commits themselves, and each check below says what it guards. What stays
 * with the checks of the pull request and with whoever reviews it: the content of a lock
 * file is not read, and an individual pull request can change files outside `.github/`
 * that the checks run.
 *
 * Commits are made without running hooks: they are built in a temporary worktree, where the
 * tools a hook calls are not installed.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { assertWorkflowsKept, onlyUpdates } from './commits.ts';
import { detailsMarkdown, hasDetails, HISTORY_TITLE, readDetails } from './details.ts';
import { renderPage } from './page.ts';
import {
  blockOf,
  BLOCKS,
  branchPrefix,
  checkoutRoot,
  COMMENT_MARKERS,
  currentRepository,
  dataDirectory,
  decodeMarker,
  describeChange,
  displayTarget,
  errorMessage,
  filesOf,
  gh,
  ghJson,
  git,
  inWorkflow,
  isRecord,
  isUpdate,
  listPullRequests,
  main,
  namedPullRequests,
  print,
  readRun,
  removeWorktrees,
  run,
  slug,
  TRIGGER,
  updateKey,
  withMarker,
  withSemanticPrefix,
} from './shared.ts';
import { IMPACTS, LEFT_OUT, readSummaries, summaryBlock } from './summaries.ts';
import { cut, plainMarkdown, toMarkdown } from './text.ts';

import type { ActionType, Marker, PullRequestData, Run, Update } from './shared.ts';

const USAGE = 'Usage: node publish.ts [--pull-request <number, URL or branch>] [--dry-run] [--no-automerge] [--base <branch>] [--branch-prefix <prefix>]';

/** How long the description of a pull request may be on GitHub, with room left for what a person adds. */
const BODY_LIMIT = 60_000;
/** How many rows the table of a description that would grow too long keeps. */
const ROWS_KEPT = 50;
/** The name the page of a pull request has among its artifacts, where people read it. */
const PAGE_NAME = '更新の詳細';

type PullRequest = {
  /** The id of the node, which the GraphQL API names the pull request by. */
  id: string;
  number: number;
  url: string;
  state: string;
  title: string;
  body: string;
  labels: { name: string }[];
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isCrossRepository: boolean;
  autoMergeRequest: unknown;
};

type Outcome = {
  name: string;
  action: ActionType;
  result: 'done' | 'skipped' | 'failed';
  detail: string;
  url?: string;
  warnings?: string[];
};

type Context = {
  root: string;
  /** `owner/name` of the repository, and its address. */
  repository: { name: string; url: string };
  session: Run;
  dryRun: boolean;
  /** The base branch as it is on the remote now, which may be ahead of where the run began. */
  baseHead: string;
  defaultBranch: string;
  /** What the branches of this plugin start with. */
  prefix: string;
  /**
   * The pull request a `fix` run is about, as whoever started this script named it, and
   * what its description on GitHub says it holds. Both as they were when this run began.
   * Null for an `update` run.
   */
  about: { pullRequest: PullRequest; marker: Marker } | null;
  /** Whether a pull request of this run may merge on its own at all. */
  automerge: boolean;
};

const PULL_REQUEST_FIELDS = 'id,number,url,state,title,body,labels,headRefName,headRefOid,baseRefName,isCrossRepository,autoMergeRequest';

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

const remoteHead = (context: Context, branch: string): string | null => {
  const line = git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], context.root);
  return line === '' ? null : (line.split('\t')[0] ?? null);
};

/**
 * What the branches of this plugin start with, as the Renovate configuration of the
 * repository says at the base commit, and `renovate/` when it does not say. Read from the
 * commit and not from the data: the data must not choose where its branches go.
 */
const configuredPrefix = (root: string, baseSha: string): string => {
  const files = ['renovate.json', 'renovate.json5', '.github/renovate.json', '.github/renovate.json5', '.gitlab/renovate.json', '.gitlab/renovate.json5', '.renovaterc', '.renovaterc.json', '.renovaterc.json5'];
  for (const file of files) {
    const shown = run('git', ['show', `${baseSha}:${file}`], { cwd: root });
    if (shown.status !== 0) {
      continue;
    }
    const found = /["']?branchPrefix["']?\s*:\s*(["'])([^"'\s]+)\1/.exec(shown.stdout)?.[2];
    return found ?? 'renovate/';
  }
  return 'renovate/';
};

const assertBranchName = (branch: unknown, context: Context): string => {
  if (typeof branch !== 'string' || run('git', ['check-ref-format', '--branch', branch]).status !== 0) {
    throw new Error(`"${String(branch)}" is not a valid branch name.`);
  }
  if (branch === context.session.baseRef || branch === context.defaultBranch) {
    throw new Error('The branch of the pull request is the base branch itself.');
  }
  if (!branch.startsWith(context.prefix) || branch === context.prefix) {
    throw new Error(`The branch ${branch} does not start with "${context.prefix}", as the branches of this plugin do. When the Renovate configuration sets another prefix where this script cannot read it, name it with --branch-prefix.`);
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
    throw new Error(`The pull request directory has no ${name}.`);
  }
  return value;
};

const outcome = (data: PullRequestData, result: Outcome['result'], detail: string, rest: Pick<Outcome, 'url' | 'warnings'> = {}): Outcome => {
  return { name: data.name, action: data.action, result, detail, ...rest };
};

/** Why something is left undone without anything having gone wrong: what it is for is no longer there. */
class Skip extends Error {}

/**
 * The pull request a directory names, with what its marker says. Only an open pull request
 * of this plugin into the base branch of the run is one to act on.
 */
const ownPullRequest = (context: Context, number: unknown, closedToo = false): { pullRequest: PullRequest; marker: Marker } => {
  const pullRequest = fetchPullRequest(assertNumber(number));
  const marker = decodeMarker(pullRequest.body);
  if ((pullRequest.state !== 'OPEN' && !closedToo) || marker === null || pullRequest.isCrossRepository || pullRequest.baseRefName !== context.session.baseRef) {
    throw new Skip(`#${pullRequest.number} is not ${closedToo ? 'a' : 'an open'} pull request of this plugin into ${context.session.baseRef}.`);
  }
  return { pullRequest, marker };
};

/**
 * Runs a step in a temporary worktree at a commit. The commits it makes there are not on
 * any branch: they are pushed by their id.
 */
const inWorktree = <T>(context: Context, start: string, step: (worktree: string) => T): T => {
  const temporary = mkdtempSync(path.join(tmpdir(), 'dependency-updater-publish-'));
  const worktree = path.join(temporary, 'tree');
  git(['worktree', 'add', '--detach', worktree, start], context.root);
  try {
    return step(worktree);
  } finally {
    run('git', ['worktree', 'remove', '--force', worktree], { cwd: context.root });
    rmSync(temporary, { recursive: true, force: true });
  }
};

/** Applies patches on top of a commit, each as a commit of its own, and returns the last one. */
const buildCommits = (context: Context, start: string, commits: { patch: string; message: string }[]): string => {
  return inWorktree(context, start, (worktree) => {
    for (const { patch, message } of commits) {
      git(['apply', '--index', patch], worktree);
      git(['commit', '--quiet', '--no-verify', '--message', message], worktree);
    }
    return git(['rev-parse', 'HEAD'], worktree);
  });
};

/** A part of a description between its markers, or nothing when it has no text. */
const block = (markers: readonly [string, string], text: string): string => {
  return text === '' ? '' : [markers[0], text, markers[1]].join('\n\n');
};

type Description = {
  kind: Marker['kind'];
  updates: Update[];
  automerge: boolean;
  unresolved: boolean;
  /** The part that summarises the updates, between its markers, or nothing. */
  summary: string;
  /** The history of an individual pull request, and its latest fix, each between its markers, or nothing. */
  details: string;
  fix: string;
  /** How many rows of the table are written. */
  rows?: number;
};

/**
 * The description of a pull request: what it is, what its updates change, how it came
 * about, the table of its updates, and what happens to it from here on.
 */
const renderBody = (description: Description): string => {
  const { kind, updates, automerge, unresolved } = description;
  const names = new Set(updates.map((update) => update.depName));
  const merging = automerge ? 'チェックが通ると、自動でマージされます。' : '自動ではマージされません。';
  let introduction = `このPRは、${names.size}件の依存関係を更新します。${merging}`;
  if (kind === 'individual') {
    const taken = 'グループから取り出した更新を、個別のPRにしたものです。理由は下にあります。';
    introduction = `${taken}${unresolved ? 'このリポジトリのスクリプトは、まだ通っていません。残っている作業は下にあります。' : ''}${merging}より新しいバージョンには追従しません。`;
  }

  const shown = updates.slice(0, description.rows ?? updates.length);
  const rows = shown.map((update) => {
    const name = update.sourceUrl !== null && /^https:\/\/[^\s()<>|]+$/.test(update.sourceUrl) ? `[${update.depName}](${update.sourceUrl})` : update.depName;
    return `| ${name} | ${describeChange(update, (version) => `\`${version}\``)} | ${update.updateType} | \`${update.packageFile}\` |`;
  });
  const footer = kind === 'group'
    ? 'グループの更新が変わると、ブランチは作り直されます。ほかの誰かがコミットをpushすると、作り直されなくなります。'
    : 'このPRが開いている間、この依存関係はグループに入りません。マージせずに閉じると、このバージョンは以後も見送られます。';

  return [
    introduction,
    // Before the table: what a reader comes for, and the link to the page, which a long table would push out of sight.
    ...[description.summary, description.details, description.fix].filter((part) => part !== ''),
    ['| パッケージ | 変更 | 種類 | ファイル |', '|---|---|---|---|', ...rows].join('\n'),
    ...(shown.length < updates.length ? [`説明が長くなるため、残り${updates.length - shown.length}件の更新はこの表から省いています。`] : []),
    `---\n<sub>dependency-updaterが、このリポジトリのRenovateの設定から作成しました。${footer}変更を頼むには、\`${TRIGGER}\`に続けて内容をコメントしてください。</sub>`,
    '',
  ].join('\n\n');
};

/**
 * The part of a description that summarises the updates, as it is, without the lines of the
 * dependencies the pull request no longer holds. Nothing when the description has no such part.
 */
const keptSummary = (body: string, updates: Update[]): string => {
  const starts = [...new Set(updates.map((update) => `- **${plainMarkdown(update.depName)}** `))];
  return blockOf(body, BLOCKS.summary)
    .split('\n')
    .filter((line) => !line.startsWith('- **') || starts.some((start) => line.startsWith(start)))
    .join('\n');
};

/**
 * The same part for a pull request that takes dependencies out of the one with this
 * description: the lines of those dependencies, and nothing when it has none of them. The
 * page stays linked, which shows them too. What the description says about lines it left
 * out was said of the other pull request.
 */
const takenSummary = (body: string, updates: Update[]): string => {
  const lines = keptSummary(body, updates).split('\n').filter((line) => !LEFT_OUT.test(line));
  return lines.some((line) => line.startsWith('- **')) ? lines.join('\n').replaceAll(/\n{3,}/g, '\n\n') : '';
};

/** The history of a pull request as the part of a description, under a title. */
const historyBlock = (markers: readonly [string, string], title: string, context: Context, name: string): string => {
  const { details } = readDetails(context.root, name);
  return hasDetails(details) ? block(markers, [`### ${title}`, detailsMarkdown(details)].join('\n\n')) : '';
};

/**
 * The description of a pull request with its marker, short enough for GitHub: first whole,
 * then with the lines of the dependencies a reader has to look at only, then with a part of
 * the table. `summaryOf` gives the part that summarises the updates, for the impacts to show.
 */
const fittingBody = (description: Omit<Description, 'summary'>, marker: Marker, summaryOf: (only: typeof IMPACTS) => string): string => {
  const choices: (() => string)[] = [
    () => renderBody({ ...description, summary: summaryOf(IMPACTS) }),
    () => renderBody({ ...description, summary: summaryOf(['affected', 'breaking']) }),
    () => renderBody({ ...description, summary: summaryOf([]) }),
    () => renderBody({ ...description, summary: summaryOf([]), rows: ROWS_KEPT }),
    () => renderBody({ ...description, summary: summaryOf([]), details: '', fix: '', rows: 0 }),
  ];
  let body = '';
  for (const choice of choices) {
    body = withMarker(choice(), marker);
    if (body.length <= BODY_LIMIT) {
      break;
    }
  }
  return body;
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
    const allowed = ghJson<{ squashMergeAllowed: boolean; mergeCommitAllowed: boolean }>(['repo', 'view', '--json', 'squashMergeAllowed,mergeCommitAllowed']);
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

const disableAutomerge = (pullRequest: PullRequest, warnings: string[]): void => {
  if (pullRequest.autoMergeRequest === null || pullRequest.autoMergeRequest === undefined) {
    return;
  }
  const result = run('gh', ['pr', 'merge', String(pullRequest.number), '--disable-auto']);
  if (result.status !== 0) {
    warnings.push(`Merging on its own could not be turned off: ${result.stderr.trim()}`);
  }
};

/**
 * Puts a branch back to what it was before a push of this script, when the step that
 * records the push failed. Left as it is, the branch would hold a commit no marker names,
 * and every later run would take it for someone else's and leave it alone.
 */
const undoPush = (context: Context, branch: string, pushed: string, previous: string | null): string => {
  const result = run('git', [
    'push',
    '--quiet',
    `--force-with-lease=refs/heads/${branch}:${pushed}`,
    'origin',
    previous === null ? `:refs/heads/${branch}` : `${previous}:refs/heads/${branch}`,
  ], { cwd: context.root });
  return result.status === 0
    ? `The branch ${branch} was put back to what it was.`
    : `The branch ${branch} could not be put back either, and has to be ${previous === null ? 'deleted' : `reset to ${previous}`} by hand: ${result.stderr.trim()}`;
};

/** Runs the step that records a push on GitHub, and takes the push back when it fails. */
const recorded = <T>(context: Context, branch: string, pushed: string, previous: string | null, step: () => T): T => {
  try {
    return step();
  } catch (error) {
    throw new Error(`${errorMessage(error)}\n${undoPush(context, branch, pushed, previous)}`, { cause: error });
  }
};

/**
 * Publishes the page of a pull request as an artifact of it, and returns the address of the
 * artifact. Under one name a pull request has one artifact of whoever publishes it, so a
 * pull request that is rebuilt gets a new version of its page, at the address it had.
 *
 * The artifact is tied to no commit. GitHub lists one that is only while that commit is the
 * head of the pull request, and the page says what the updates change, which stays true
 * when a fix or a commit of a person follows.
 */
const publishPage = (context: Context, number: number, page: string): string => {
  const artifact: unknown = JSON.parse(gh(
    ['api', '--method', 'PUT', `repos/${context.repository.name}/pulls/${number}/artifacts/${encodeURIComponent(PAGE_NAME)}`, '--input', '-'],
    JSON.stringify({ type: 'embedded_html', body: page }),
  ));
  if (!isRecord(artifact) || !Number.isSafeInteger(artifact['number'])) {
    throw new Error('GitHub did not say which number the artifact has.');
  }
  // GitHub does not return the address. It is made of the two numbers.
  return `${context.repository.url}/pull/${number}/artifacts/${String(artifact['number'])}`;
};

const comment = (number: number, body: string): void => {
  gh(['pr', 'comment', String(number), '--body-file', '-'], body);
};

/**
 * Why a branch that exists without an open pull request may not be replaced, or null when
 * it may: what is on it is what this plugin pushed for a pull request that is closed now.
 */
const whyNotReplaceable = (branch: string, head: string): string | null => {
  const earlier = ghJson<{ number: number; state: string; body: string; headRefOid: string; isCrossRepository: boolean }[]>(
    ['pr', 'list', '--head', branch, '--state', 'all', '--limit', '30', '--json', 'number,state,body,headRefOid,isCrossRepository'],
  );
  if (earlier.some((pullRequest) => pullRequest.state === 'OPEN' && !pullRequest.isCrossRepository)) {
    return 'A pull request is open from the branch, which the run did not know.';
  }
  // Not one from a fork: its branch only shares the name.
  const own = earlier.some((pullRequest) => !pullRequest.isCrossRepository && decodeMarker(pullRequest.body) !== null && pullRequest.headRefOid === head);
  return own ? null : 'The branch exists and was not pushed by this plugin.';
};

const validUpdates = (data: PullRequestData): Update[] => {
  if (!Array.isArray(data.updates) || data.updates.length === 0 || !data.updates.every((update) => isUpdate(update))) {
    throw new Error('The pull request directory has no valid list of updates.');
  }
  return data.updates;
};

const open = (context: Context, data: PullRequestData): Outcome => {
  const { session, dryRun, root } = context;
  const branch = assertBranchName(data.branch, context);
  const title = cut(assertText(data.title, 'title'), 250);
  if (data.kind !== 'group' && data.kind !== 'individual') {
    throw new Error('The pull request directory has no valid kind.');
  }
  let updates = validUpdates(data);
  let labels = Array.isArray(data.labels) ? data.labels.filter((label) => typeof label === 'string') : [];
  const files = filesOf(root, data.name);
  const warnings: string[] = [];

  // A fix run is prepared next to the code of a dependency. What it opens is held to the
  // pull request it is about, as GitHub has it: its updates, its labels, and for a new
  // pull request a branch that is named for one of its dependencies.
  if (context.about !== null) {
    const about = context.about.marker;
    const known = new Map(about.updates.map((update) => [updateKey(update), update]));
    updates = data.updates.flatMap((update) => known.get(updateKey(update)) ?? []);
    const own = data.pullRequest === context.about.pullRequest.number;
    const named = updates.some((update) => branch.startsWith(`${branchPrefix(context.about?.pullRequest.headRefName ?? '')}${slug(update.depName)}-`));
    if (updates.length !== data.updates.length || (own ? branch !== context.about.pullRequest.headRefName : !named)) {
      throw new Error(`The pull request directory is not one for updates of #${context.about.pullRequest.number}, on its branch or on one named for a dependency of it.`);
    }
    const allowed = new Set(context.about.pullRequest.labels.map((label) => label.name));
    labels = labels.filter((label) => allowed.has(label));
  }

  // What the branch holds now, and whether it may be replaced.
  const current = remoteHead(context, branch);
  let existing: PullRequest | null = null;
  if (data.pullRequest === null) {
    const reason = current === null ? null : whyNotReplaceable(branch, current);
    if (reason !== null) {
      throw new Skip(reason);
    }
  } else {
    const own = ownPullRequest(context, data.pullRequest);
    existing = own.pullRequest;
    if (existing.headRefName !== branch) {
      throw new Skip(`#${existing.number} is not a pull request from the branch ${branch}.`);
    }
    if (own.marker.kind !== data.kind || own.marker.head !== existing.headRefOid || current !== existing.headRefOid || data.head !== existing.headRefOid) {
      throw new Skip(`#${existing.number} is no longer what it was when the run looked at it: someone pushed to it, or it was rebuilt since. Its branch is not replaced.`);
    }
  }

  if (!existsSync(files.updatePatch)) {
    throw new Error('The pull request directory has no patch of its updates.');
  }
  const commits = [{ patch: files.updatePatch, message: title }];
  if (existsSync(files.fixPatch)) {
    if (data.kind === 'group') {
      throw new Error('A group may not carry changes besides its updates.');
    }
    commits.push({ patch: files.fixPatch, message: withSemanticPrefix(cut(assertText(data.fixSubject, 'subject for its fix'), 200), title) });
  }
  const head = buildCommits(context, session.baseSha, commits);
  assertWorkflowsKept(root, session.baseSha, head, updates);

  // A pull request merges on its own when the run asks for it and its commits are nothing
  // but its updates. What a fix run opens is held to what the configuration lets the pull
  // request it is about do, as its marker on GitHub says.
  const fixed = commits.length === 2;
  const unresolved = data.kind === 'individual' && data.unresolved === true;
  let automerge = context.automerge && data.automerge?.wanted === true && (context.about === null || context.about.marker.automerge);
  if (automerge && (fixed || unresolved || data.reason === 'decision')) {
    automerge = false;
    warnings.push('The pull request was asked to merge on its own, but holds more than its updates or waits for a person, so it does not.');
  }
  if (automerge && !onlyUpdates(root, session.baseSha, head, updates)) {
    automerge = false;
    warnings.push('The commit changes more than lock files and the versions in the files of its updates, so the pull request does not merge on its own.');
  }

  const marker: Marker = {
    version: 2,
    kind: data.kind,
    updates,
    head,
    automerge,
    ...(fixed ? { fixed: true } : {}),
    ...(data.kind === 'individual' && data.reason !== null ? { reason: data.reason } : {}),
    ...(unresolved ? { unresolved: true } : {}),
  };
  // What the updates change, as the readers summarised it: shown as text, and nothing is decided from it.
  const shownData = { ...data, updates };
  const { summaries, suggestions } = readSummaries(root, shownData);
  // A fix run reads no release notes. What it rebuilds keeps the summary it has, for the updates it still
  // holds, and what it takes out of a group takes the lines of its dependencies along from there.
  let earlier = '';
  if (context.about !== null && summaries.length === 0) {
    earlier = existing === null ? takenSummary(context.about.pullRequest.body, updates) : keptSummary(existing.body, updates);
  }
  /** The description, which links to the page of the pull request when it has one. */
  const bodyWith = (page: string | null): string => fittingBody({
    kind: data.kind,
    updates,
    automerge,
    unresolved,
    details: data.kind === 'individual' ? historyBlock(BLOCKS.details, HISTORY_TITLE, context, data.name) : '',
    fix: '',
  }, marker, (only) => (earlier === '' ? summaryBlock(shownData, summaries, page, only) : earlier));
  // The page of a pull request an update run opens or rebuilds. A fix run reads no release notes, and writes none.
  const hasPage = context.about === null;
  /**
   * The page, written here and not taken from the data: whoever prepared the run decides
   * what a summary says, and never what the page is. It says what this script decided, too:
   * the updates, the branch, and whether the pull request merges on its own.
   */
  const pageOf = (number: number | null): string => renderPage(
    session,
    { ...shownData, title, branch, pullRequest: number, unresolved, automerge: { ...data.automerge, wanted: automerge } },
    { summaries, suggestions, details: readDetails(root, data.name).details },
    new Date(),
  );

  if (dryRun) {
    // The description and the page are left to read next to the data, as they would be written.
    writeFileSync(files.description, bodyWith(null));
    let written = false;
    if (hasPage) {
      // As when it is published: a page that cannot be written keeps no pull request back.
      try {
        writeFileSync(files.page, pageOf(existing?.number ?? null));
        written = true;
      } catch (error) {
        warnings.push(`The page of the pull request could not be written, so it would be opened without one: ${errorMessage(error)}`);
      }
    }
    const change = existing === null ? 'create a pull request' : `rebuild #${existing.number}`;
    return outcome(data, 'done', `Would push ${head} to ${branch} and ${change} titled "${title}"${automerge ? ', merging on its own' : ''}. Its description is in ${files.description}${written ? `, and its page in ${files.page}` : ''}.`, { warnings });
  }

  // The branch is only replaced when it still holds what was read above.
  const lease = current === null ? [] : [`--force-with-lease=refs/heads/${branch}:${current}`];
  git(['push', '--quiet', ...lease, 'origin', `${head}:refs/heads/${branch}`], root);

  // A pull request is not kept back for its page: without one, its description carries no link.
  const publishedPage = (number: number): string | null => {
    if (!hasPage) {
      return null;
    }
    try {
      return publishPage(context, number, pageOf(number));
    } catch (error) {
      warnings.push(`The page of the pull request could not be published as an artifact of it, so its description links to none. Pull request artifacts are a public preview of github.com. ${errorMessage(error)}`);
      return null;
    }
  };

  let pullRequest: PullRequest;
  if (existing === null) {
    const url = recorded(context, branch, head, current, () => {
      return gh(['pr', 'create', '--head', branch, '--base', session.baseRef, '--title', title, '--body-file', '-'], bodyWith(null));
    });
    pullRequest = ghJson<PullRequest>(['pr', 'view', url, '--json', PULL_REQUEST_FIELDS]);
    // The page is an artifact of the pull request, so it follows it, and its link follows the page.
    const page = publishedPage(pullRequest.number);
    if (page !== null) {
      try {
        gh(['pr', 'edit', String(pullRequest.number), '--body-file', '-'], bodyWith(page));
      } catch (error) {
        warnings.push(`The page of the pull request is published at ${page}, but its description could not be given the link: ${errorMessage(error)}`);
      }
    }
  } else {
    const { number } = existing;
    const page = publishedPage(number);
    recorded(context, branch, head, current, () => gh(['pr', 'edit', String(number), '--title', title, '--body-file', '-'], bodyWith(page)));
    pullRequest = existing;
  }

  addLabels(pullRequest.number, labels, warnings);
  // The marker keeps what was asked for. Whether GitHub took it is only reported.
  const merging = automerge && enableAutomerge(pullRequest, warnings);
  if (!automerge) {
    disableAutomerge(pullRequest, warnings);
  }
  if (existing !== null && context.about !== null && session.fix?.instructed === true && data.kind === 'individual') {
    // The commits a reviewer may have read are gone from the branch, so say what replaced them.
    comment(pullRequest.number, '依頼のとおり、このPRをベースブランチの上で作り直しました。更新を適用し直しています。');
  }

  const change = existing === null ? 'Created' : 'Rebuilt';
  return outcome(data, 'done', `${change} #${pullRequest.number} "${title}" with ${updates.length} update(s)${merging ? ', merging on its own' : ''}.`, { url: pullRequest.url, warnings });
};

/** The description of a pull request as it is, with its marker and what it says about merging changed. */
const rewrittenBody = (pullRequest: PullRequest, marker: Marker, fix: string | null): string => {
  return fittingBody({
    kind: marker.kind,
    updates: marker.updates,
    automerge: marker.automerge,
    unresolved: marker.unresolved === true,
    details: blockOf(pullRequest.body, BLOCKS.details),
    fix: fix ?? blockOf(pullRequest.body, BLOCKS.fix),
  }, marker, () => blockOf(pullRequest.body, BLOCKS.summary));
};

const push = (context: Context, data: PullRequestData): Outcome => {
  const { root, session } = context;
  const { pullRequest, marker } = ownPullRequest(context, data.pullRequest);
  const files = filesOf(root, data.name);
  const warnings: string[] = [];
  if (marker.kind !== 'individual') {
    throw new Skip(`#${pullRequest.number} is a group, and a fix only goes to an individual pull request.`);
  }
  if (typeof data.head !== 'string' || pullRequest.headRefOid !== data.head) {
    throw new Skip(`#${pullRequest.number} has changed since the fix was written, so the fix is not pushed.`);
  }
  if (!existsSync(files.fixPatch)) {
    throw new Error('The pull request directory has no patch of its fix.');
  }

  const message = withSemanticPrefix(cut(assertText(data.fixSubject, 'subject for its fix'), 200), pullRequest.title);
  const head = buildCommits(context, data.head, [{ patch: files.fixPatch, message }]);
  // A further commit changes nothing there that the update did not: the versions are the same ones.
  assertWorkflowsKept(root, data.head, head, marker.updates);
  if (context.dryRun) {
    return outcome(data, 'done', `Would push the fix ${head} to #${pullRequest.number}.`);
  }

  // Before the push: a fix must never be merged by a setting that was meant for the update alone.
  disableAutomerge(pullRequest, warnings);
  git(['push', '--quiet', 'origin', `${head}:refs/heads/${pullRequest.headRefName}`], root);
  const next: Marker = {
    ...marker,
    // A branch someone else pushed to stays one this plugin does not rebuild: its marker keeps naming the old commit.
    head: marker.head === data.head ? head : marker.head,
    automerge: false,
    fixed: true,
  };
  if (data.unresolved === true) {
    next.unresolved = true;
  } else {
    delete next.unresolved;
  }
  const { details } = readDetails(root, data.name);
  const said = hasDetails(details) ? detailsMarkdown(details) : `修正をpushしました: ${toMarkdown(message)}`;
  recorded(context, pullRequest.headRefName, head, data.head, () => {
    return gh(['pr', 'edit', String(pullRequest.number), '--body-file', '-'], rewrittenBody(pullRequest, next, historyBlock(BLOCKS.fix, '最新の修正', context, data.name)));
  });
  const instructed = session.fix?.instructed === true;
  comment(pullRequest.number, [`### ${instructed ? '依頼のとおり、修正をpushしました' : '失敗したチェックに対する修正をpushしました'}`, said, instructed ? COMMENT_MARKERS.fixRequested : COMMENT_MARKERS.fixAuto].join('\n\n'));

  return outcome(data, 'done', `Pushed a fix to #${pullRequest.number}.`, { url: pullRequest.url, warnings });
};

const rebase = (context: Context, data: PullRequestData): Outcome => {
  const { root } = context;
  const { pullRequest, marker } = ownPullRequest(context, data.pullRequest);
  if (typeof data.head !== 'string' || pullRequest.headRefOid !== data.head || marker.head !== data.head) {
    throw new Skip(`#${pullRequest.number} has changed since the run began.`);
  }

  git(['fetch', '--quiet', 'origin', pullRequest.headRefName], root);
  const commits = git(['rev-list', '--reverse', data.head, '--not', context.baseHead], root).split('\n').filter((commit) => commit !== '');
  const head = inWorktree(context, context.baseHead, (worktree) => {
    const picked = run('git', ['cherry-pick', '--allow-empty', ...commits], { cwd: worktree });
    return picked.status === 0 ? git(['rev-parse', 'HEAD'], worktree) : null;
  });
  if (head === null) {
    throw new Skip(`The commits of #${pullRequest.number} do not apply to the base branch any more.`);
  }
  if (context.dryRun) {
    return outcome(data, 'done', `Would move #${pullRequest.number} onto the base branch.`);
  }

  git(['push', '--quiet', `--force-with-lease=refs/heads/${pullRequest.headRefName}:${data.head}`, 'origin', `${head}:refs/heads/${pullRequest.headRefName}`], root);
  recorded(context, pullRequest.headRefName, head, data.head, () => {
    return gh(['pr', 'edit', String(pullRequest.number), '--body-file', '-'], withMarker(pullRequest.body, { ...marker, head }));
  });
  return outcome(data, 'done', `Moved #${pullRequest.number} onto the base branch.`, { url: pullRequest.url });
};

const close = (context: Context, data: PullRequestData): Outcome => {
  const { pullRequest, marker } = ownPullRequest(context, data.pullRequest);
  if (marker.head !== pullRequest.headRefOid) {
    throw new Skip(`#${pullRequest.number} no longer holds what this plugin pushed, so it is not closed.`);
  }
  const reason = toMarkdown(cut(assertText(data.note, 'reason to close for'), 400));
  if (context.dryRun) {
    return outcome(data, 'done', `Would close #${pullRequest.number}: ${reason}`);
  }

  gh(['pr', 'close', String(pullRequest.number), '--comment', reason]);
  const warnings: string[] = [];
  const deleted = run('git', ['push', '--quiet', `--force-with-lease=refs/heads/${pullRequest.headRefName}:${pullRequest.headRefOid}`, 'origin', `:refs/heads/${pullRequest.headRefName}`], { cwd: context.root });
  if (deleted.status !== 0) {
    warnings.push(`The branch ${pullRequest.headRefName} could not be deleted: ${deleted.stderr.trim()}`);
  }
  return outcome(data, 'done', `Closed #${pullRequest.number}: ${reason}`, { url: pullRequest.url, warnings });
};

/** What a comment says: the history of its pull request directory, part by part, each sentence as text. */
const said = (context: Context, data: PullRequestData): string => {
  const { details } = readDetails(context.root, data.name);
  if (hasDetails(details)) {
    return detailsMarkdown(details);
  }
  // What state.ts wrote itself, as the answer to an instruction.
  const note = typeof data.note === 'string' ? toMarkdown(cut(data.note, 400)) : '';
  if (note === '') {
    throw new Error('There is nothing to say: the pull request directory has no history in details.json.');
  }
  return note;
};

const rerun = (context: Context, data: PullRequestData): Outcome => {
  const { pullRequest } = ownPullRequest(context, data.pullRequest);
  // Only runs of the commit the pull request is at: the ids come from the data.
  const viewed = (Array.isArray(data.runs) ? data.runs.map((id) => assertNumber(id)) : []).flatMap((id) => {
    const view = run('gh', ['run', 'view', String(id), '--json', 'headSha,status', '--jq', '[.headSha, .status] | @tsv']);
    const [headSha, status] = view.stdout.trim().split('\t');
    return view.status === 0 && headSha === pullRequest.headRefOid ? [{ id, status }] : [];
  });
  if (viewed.length === 0) {
    throw new Skip(`None of the workflow runs is one of the commit #${pullRequest.number} is at.`);
  }
  // GitHub runs the failed jobs of a run again only once the run has ended. A job that is
  // not required can still be running, and the workflow that fixes starts again when it ends.
  if (viewed.some((entry) => entry.status !== 'completed')) {
    throw new Skip(`A workflow run of #${pullRequest.number} has not ended yet, so its failed jobs cannot be run again.`);
  }
  const runs = viewed.map((entry) => entry.id);
  const text = said(context, data);
  if (context.dryRun) {
    return outcome(data, 'done', `Would run the failed jobs of ${runs.length} workflow run(s) of #${pullRequest.number} again.`);
  }

  for (const id of runs) {
    gh(['run', 'rerun', String(id), '--failed']);
  }
  comment(pullRequest.number, ['### 失敗したジョブをもう一度実行します', 'この失敗は、このPRの更新とは関係がなさそうです。', text, COMMENT_MARKERS.rerun(pullRequest.headRefOid)].join('\n\n'));
  return outcome(data, 'done', `Ran the failed jobs of #${pullRequest.number} again.`, { url: pullRequest.url });
};

const leaveComment = (context: Context, data: PullRequestData): Outcome => {
  // An answer also goes to a pull request that is closed: whoever asked there waits for it.
  const { pullRequest, marker } = ownPullRequest(context, data.pullRequest, data.comment === 'reply');
  const text = said(context, data);
  if (data.comment !== 'hand-over') {
    if (context.dryRun) {
      return outcome(data, 'done', `Would answer the instruction on #${pullRequest.number} with a comment.`);
    }
    comment(pullRequest.number, ['### 対応しませんでした', text].join('\n\n'));
    return outcome(data, 'done', `Answered the instruction on #${pullRequest.number} with a comment.`, { url: pullRequest.url });
  }
  if (context.dryRun) {
    return outcome(data, 'done', `Would hand #${pullRequest.number} over with a comment.`);
  }

  const warnings: string[] = [];
  disableAutomerge(pullRequest, warnings);
  if (marker.automerge) {
    // The description said that it merges on its own, which stops being true here.
    gh(['pr', 'edit', String(pullRequest.number), '--body-file', '-'], rewrittenBody(pullRequest, { ...marker, automerge: false }, null));
  }
  comment(pullRequest.number, ['### このPRは人の対応が必要です', text, COMMENT_MARKERS.handOver(pullRequest.headRefOid)].join('\n\n'));
  return outcome(data, 'done', `Handed #${pullRequest.number} over with a comment.`, { url: pullRequest.url, warnings });
};

/**
 * Whether a pull request directory is one a `fix` run can hold: a new individual pull
 * request, or something done to the pull request the run is about. Anything else, such as
 * closing or rebuilding another pull request, is what an `update` run does.
 */
const belongsToFix = (data: PullRequestData, number: number): boolean => {
  if (data.pullRequest === number) {
    return true;
  }
  return data.action === 'open' && data.kind === 'individual' && data.pullRequest === null;
};

const publish = (context: Context, data: PullRequestData): Outcome => {
  switch (data.action) {
    case 'open': {
      return open(context, data);
    }
    case 'push': {
      return push(context, data);
    }
    case 'rebase': {
      return rebase(context, data);
    }
    case 'close': {
      return close(context, data);
    }
    case 'rerun': {
      return rerun(context, data);
    }
    case 'comment': {
      return leaveComment(context, data);
    }
    default: {
      throw new Error('The pull request directory names an action this script does not know.');
    }
  }
};

/**
 * Says on the group a `fix` run was about which of its updates were taken out, and where
 * to. The group itself was rebuilt without them in the same run.
 */
const reportSplit = (context: Context, pullRequests: PullRequestData[], outcomes: Outcome[]): void => {
  if (context.dryRun || context.about === null || context.about.marker.kind !== 'group') {
    return;
  }
  const opened = pullRequests.filter((data) => {
    return data.action === 'open' && data.kind === 'individual' && data.pullRequest === null
      && outcomes.some((result) => result.name === data.name && result.result === 'done' && result.url !== undefined);
  });
  if (opened.length === 0) {
    return;
  }
  const lines = opened.map((data) => {
    const url = outcomes.find((result) => result.name === data.name)?.url ?? '';
    const names = [...new Set(data.updates.map((update) => `${update.depName} ${displayTarget(update)}`))].join(', ');
    return `- ${toMarkdown(names)}: ${url}`;
  });
  const number = context.about.pullRequest.number;
  const closed = pullRequests.some((data) => data.pullRequest === number && data.action === 'close');
  comment(number, ['次の更新を、個別のPRに移しました。', lines.join('\n'), ...(closed ? [] : ['このPRには、残りの更新が入っています。'])].join('\n\n'));
};

process.exitCode = await main(() => {
  const { values, positionals } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      'no-automerge': { type: 'boolean', default: false },
      'base': { type: 'string' },
      'branch-prefix': { type: 'string' },
      'pull-request': { type: 'string' },
    },
    allowPositionals: true,
  });
  if (0 < positionals.length) {
    throw new Error(USAGE);
  }
  const root = checkoutRoot();
  const session = readRun(root);
  const dryRun = values['dry-run'];
  const repository = currentRepository();
  if (repository.name !== session.repository) {
    throw new Error(`The data in ${dataDirectory(root)} is of ${String(session.repository)}, but this directory is a clone of ${repository.name}.`);
  }
  if (run('git', ['config', 'user.name'], { cwd: root }).stdout.trim() === '' || run('git', ['config', 'user.email'], { cwd: root }).stdout.trim() === '') {
    throw new Error('git has no user.name or user.email to commit with. Set both, for example to the identity of the GitHub App that pushes.');
  }
  // Both are passed to git, which would read a value that starts with a dash as an option.
  if (typeof session.baseRef !== 'string' || run('git', ['check-ref-format', '--branch', session.baseRef]).status !== 0) {
    throw new Error('The data names no valid base branch.');
  }
  if (typeof session.baseSha !== 'string' || !/^[0-9a-f]{40,64}$/.test(session.baseSha)) {
    throw new Error('The data names no commit the run began on.');
  }
  // Not from the data: it would otherwise choose which branch its pull requests go into.
  const expectedBase = values.base ?? repository.defaultBranch;
  if (session.baseRef !== expectedBase) {
    throw new Error(`The data is for the base branch ${session.baseRef}, but this run publishes to ${expectedBase}. Pass --base when another branch than the default one is meant.`);
  }
  // Not from the data either: it would otherwise choose what it is held to. The data of the
  // `fix` skill is prepared next to code of the dependencies, and is the fix of one pull
  // request, which whoever starts this script names.
  const named = values['pull-request'];
  let about: Context['about'] = null;
  if (named === undefined) {
    if (session.kind !== 'update' || (session.pullRequest ?? null) !== null) {
      throw new Error('The data is not that of the `update` skill. Name the pull request a `fix` run is about with --pull-request.');
    }
  } else {
    if (session.kind !== 'fix') {
      throw new Error('--pull-request names the pull request a run of the `fix` skill is about, and this data is not of one.');
    }
    const found = findNamedPullRequest(named, expectedBase);
    if (!new URL(found.url).pathname.toLowerCase().startsWith(`/${repository.name.toLowerCase()}/`) || session.pullRequest !== found.number) {
      throw new Error(`The data is not about ${found.url}, which is the pull request this run was started for.`);
    }
    const pullRequest = fetchPullRequest(found.number);
    const marker = decodeMarker(pullRequest.body);
    if (pullRequest.isCrossRepository || marker === null) {
      throw new Error(`${found.url} is not a pull request of this plugin, so there is nothing of this plugin to fix in it.`);
    }
    about = { pullRequest, marker };
  }
  git(['fetch', '--quiet', 'origin', session.baseRef], root);
  const baseHead = git(['rev-parse', 'FETCH_HEAD'], root);
  if (run('git', ['cat-file', '-e', `${session.baseSha}^{commit}`], { cwd: root }).status !== 0) {
    throw new Error(`The commit ${session.baseSha} the run began on is not in this clone. Fetch the whole history of ${session.baseRef}.`);
  }
  if (run('git', ['merge-base', '--is-ancestor', session.baseSha, baseHead], { cwd: root }).status !== 0) {
    throw new Error(`The commit ${session.baseSha} the run began on is not part of ${session.baseRef}.`);
  }
  // The branches are built on that commit, and its workflows run when they are pushed. An
  // earlier commit of the base branch may hold workflows that were changed for a reason.
  if (run('git', ['diff', '--quiet', session.baseSha, baseHead, '--', '.github'], { cwd: root }).status !== 0) {
    throw new Error(`The files under .github/ of ${session.baseRef} are no longer what they were at ${session.baseSha}, where the run began. Start the run again.`);
  }
  const context: Context = {
    root,
    repository: { name: repository.name, url: repository.url },
    session,
    dryRun,
    baseHead,
    defaultBranch: repository.defaultBranch,
    prefix: values['branch-prefix'] ?? configuredPrefix(root, session.baseSha),
    automerge: !values['no-automerge'],
    about,
  };

  const pullRequests = listPullRequests(root);
  const outcomes: Outcome[] = [];
  for (const data of pullRequests) {
    if (data.status === 'abandoned') {
      outcomes.push(outcome(data, 'skipped', `It was given up: ${typeof data.note === 'string' ? cut(data.note, 400) : 'no reason was given'}`));
      continue;
    }
    if (data.status !== 'ready') {
      outcomes.push(outcome(data, 'skipped', `It was not finished: whoever prepared the run stopped while it was ${String(data.status)}.`));
      continue;
    }
    if (about !== null && !belongsToFix(data, about.pullRequest.number)) {
      outcomes.push(outcome(data, 'failed', `It is not something the fix of #${about.pullRequest.number} can hold.`));
      continue;
    }
    try {
      outcomes.push(publish(context, data));
    } catch (error) {
      outcomes.push(outcome(data, error instanceof Skip ? 'skipped' : 'failed', errorMessage(error)));
    }
  }
  try {
    reportSplit(context, pullRequests, outcomes);
  } catch (error) {
    // What was published is still reported below: only the comment that points to it is missing.
    process.stderr.write(`The pull request the fix is about could not be told where its updates went: ${errorMessage(error)}\n`);
  }

  const count = (result: Outcome['result']): number => outcomes.filter((candidate) => candidate.result === result).length;
  print({ dryRun, outcomes });
  process.stdout.write(`Published: ${count('done')} done, ${count('skipped')} skipped, ${count('failed')} failed${dryRun ? ' (dry run)' : ''}\n`);
  // Skipped without a word, a session that ended early would look like a run with little to do.
  const unfinished = pullRequests.filter((data) => data.status !== 'ready' && data.status !== 'abandoned').map((data) => data.name);
  if (inWorkflow() && 0 < unfinished.length) {
    process.stdout.write(`::warning title=dependency-updater::${unfinished.length} pull request(s) were not finished when the session that prepared them ended, and are not published: ${unfinished.join(', ')}. The next run tries them again.\n`);
  }

  // By hand, what a run leaves behind is tidied up once all of it is published. A run with
  // a failure is kept for whoever looks into it, and a job of a workflow leaves nothing.
  if (!dryRun && !inWorkflow() && count('failed') === 0) {
    rmSync(dataDirectory(root), { recursive: true, force: true });
    removeWorktrees(root);
  }
  return count('failed') === 0 ? 0 : 1;
});
