/**
 * Shared helpers for the dependency-updater scripts: running `git` and `gh`, the hidden
 * marker that carries the state of a pull request, and the session file through which the
 * scripts and the skills hand work to each other.
 *
 * Nothing is remembered between runs except on GitHub: what a pull request of this plugin
 * holds is read back from the marker in its description, and what was tried on it from the
 * markers in its comments.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

/** One update of one dependency in one file, as Renovate reports it. */
export type Update = {
  manager: string;
  datasource: string;
  packageFile: string;
  depName: string;
  currentValue: string | null;
  currentDigest: string | null;
  newValue: string | null;
  newVersion: string | null;
  newDigest: string | null;
  /** `major`, `minor`, `patch`, `digest`, `pin`, `pinDigest` and the other types Renovate knows. */
  updateType: string;
  sourceUrl: string | null;
};

/**
 * How the changes of a dependency between two versions bear on the repository, as the review
 * found it: `affected` when a change its release notes name applies to a place in the
 * repository, `breaking` when they name changes that break code and none of them was found
 * to apply, `none` when they name no such change, and `unknown` when there were no notes or
 * nobody read them.
 */
export type Impact = 'affected' | 'breaking' | 'none' | 'unknown';

/** The names a repository keeps its changelog under, at its root, in the order they are looked for. */
export const CHANGELOG_FILES = ['CHANGELOG.md', 'HISTORY.md', 'History.md', 'CHANGES.md'] as const;

/**
 * Where the maintainers of a dependency wrote what changed between two versions: the
 * releases of its repository on GitHub, or the changelog at the root of that repository.
 */
export type NotesSource = 'releases' | (typeof CHANGELOG_FILES)[number];

/**
 * What an update of a dependency changes, for the person who reads its pull request: a line
 * for the description, and the points and places the page of the pull request shows.
 *
 * The text comes from a reading of release notes, which people outside the repository wrote.
 * It is shown and never acted on, and summaries.ts decides how it is written into Markdown
 * and HTML. Read the summaries of a session or of a marker with `summariesOf` of that file,
 * and never as they are.
 */
export type Summary = {
  depName: string;
  impact: Impact;
  headline: string;
  /** What changed between the two versions, the changes that break code first. */
  changes: string[];
  /** For `affected`: where the repository uses what changed, and what has to change there. */
  places: string[];
  /** The versions the summary describes, as `targetKey` writes them. One of another version says nothing about an update. */
  targets: string[];
  /**
   * Where the notes the summary was written from were read, which is what a reader is sent
   * to. review.ts sets it from what units.ts read, and never from what a summary says.
   * Absent when no notes were found.
   */
  notesSource?: NotesSource;
};

/** `hold`: why the review of a group held an update back. `fix`: what broke with an update, and what was changed for it. */
export type InvestigationKind = 'hold' | 'fix';

/**
 * What was found out about the update of an isolated pull request, in parts that are the
 * same for every pull request: investigation.ts names them. Like a summary, it comes from a
 * session that reads text others wrote. Read one a session or a marker holds with
 * `investigationOf` of that file, and never as it is.
 */
export type Investigation = {
  kind: InvestigationKind;
  /** The sentences of each part, by the key of the part. */
  parts: Record<string, string[]>;
};

/**
 * `group` holds the updates Renovate puts on one branch. `isolated` holds one dependency
 * that was taken out of a group: because it broke the checks of the group, together with
 * the changes that make it pass, or because the review of the group held it back for a
 * person to decide.
 */
export type PullRequestKind = 'group' | 'isolated';

/** What the marker in the description of a pull request records. */
export type Marker = {
  version: 1;
  kind: PullRequestKind;
  branch: string;
  title: string;
  labels: string[];
  automerge: boolean;
  updates: Update[];
  /** The commit this plugin pushed last. A head that differs means someone else pushed. */
  head: string;
  /** For a group: its updates were looked at one by one before they were applied. */
  reviewed?: boolean;
  /** For a group: that look was one that says what each update changes. Without it, the updates are looked at once more when the group is rebuilt. */
  summarised?: boolean;
  /** For an isolated pull request: the review of its group held the update back. */
  held?: boolean;
  /**
   * For a held pull request: it is held because the code of the repository has to change
   * with the update, and for nothing else. The `fix` skill makes that change, also when the
   * checks pass. One that is held for another reason waits for a decision.
   */
  needsFix?: boolean;
  /** What the updates change, as their review summarised it. Kept here so that a later run can show it again without a second review. */
  summaries?: Summary[];
  /** For an isolated pull request: what was found out about its update. Kept here so that a later run can write it again, and the `fix` skill start from it. */
  investigation?: Investigation;
};

/** The look each update of a group gets before it is applied, which review.ts records. */
export type Review = {
  /** Whether the result was recorded. `verify` waits for it. */
  done: boolean;
  /**
   * The keys of the updates to look at: the ones the pull request of the group did not hold
   * when it was last reviewed.
   */
  pending: string[];
};

export type ActionStatus = 'pending' | 'prepared' | 'failed';

type ActionBase = {
  id: string;
  status: ActionStatus;
  /** Why the action failed, or why it is there, for the person who reads the result. */
  note: string | null;
};

/** Create a pull request, or rebuild the branch of one, from the base branch. */
export type OpenAction = ActionBase & {
  type: 'open';
  kind: PullRequestKind;
  branch: string;
  title: string;
  labels: string[];
  automerge: boolean;
  updates: Update[];
  /** The pull request whose branch is rebuilt, or null to create one. */
  pullRequest: number | null;
  /**
   * The message of the commit that follows the update: set by work.ts when it found changes
   * for one, and by plan.ts when it rebuilds an isolated pull request that had such a commit.
   */
  fixMessage: string | null;
  /** For a group of an `update` session: the review of its updates. */
  review?: Review;
  /**
   * For a group: the keys of the updates its review took out. They are not applied with
   * the group, which `verify` checks.
   */
  withheld?: string[];
  /** For an isolated pull request: the review of its group held the update back. */
  held?: boolean;
  /** For a held pull request: the code of the repository has to change with the update, and nothing else holds it. */
  needsFix?: boolean;
  /** What the updates change: carried over from the pull request that is rebuilt, and recorded by review.ts for the updates it looked at. */
  summaries?: Summary[];
  /** For an isolated pull request: what was found out about its update. Carried over from the one that is rebuilt, and recorded by work.ts when the action ends. */
  investigation?: Investigation;
};

/** Add a commit to the branch of an isolated pull request. */
export type FixAction = ActionBase & {
  type: 'fix';
  pullRequest: number;
  branch: string;
  /** The head the fix was written on. The fix is not pushed onto another one. */
  head: string;
  fixMessage: string | null;
  /** What the fix is for and what it changes, which work.ts records when the action ends. Posted with the fix. */
  investigation?: Investigation;
};

/** Move the commits of a pull request onto the base branch, without changing them. */
export type RebaseAction = ActionBase & {
  type: 'rebase';
  pullRequest: number;
  branch: string;
  head: string;
};

export type CloseAction = ActionBase & {
  type: 'close';
  pullRequest: number;
  branch: string;
  reason: string;
};

export type RerunAction = ActionBase & {
  type: 'rerun';
  pullRequest: number;
  runs: number[];
};

/** Hand a pull request over to a person, with what was found. */
export type CommentAction = ActionBase & {
  type: 'comment';
  pullRequest: number;
};

export type Action = OpenAction | FixAction | RebaseAction | CloseAction | RerunAction | CommentAction;

export type FailingCheck = {
  name: string;
  conclusion: string;
  url: string | null;
  /** The workflow run the check belongs to, or null when it is not one of GitHub Actions. */
  run: number | null;
  /** The job of that run the check is, or null likewise. */
  job: number | null;
  /** The file the log of the failed steps was saved to, or null when it could not be read. */
  logFile: string | null;
  /** Why no log was saved, when none was although the check is one of GitHub Actions. */
  logProblem?: string | undefined;
};

export type SessionPullRequest = {
  number: number;
  url: string;
  head: string;
  marker: Marker;
  failingChecks: FailingCheck[];
  /** How many fixes were pushed to the pull request so far. */
  fixAttempts: number;
  /** Whether the failed jobs of this head were already run a second time. */
  rerunDone: boolean;
};

export type Session = {
  tool: 'dependency-updater';
  version: 1;
  kind: 'update' | 'fix';
  /**
   * Who publishes the result: `skill` when the skill runs publish.ts itself, `caller` when
   * something else does, such as a later job that holds the token to write with.
   */
  publish: 'skill' | 'caller';
  /** `owner/name`, which publish.ts compares with the repository it is run in. */
  repository: string;
  /**
   * The account whose pull requests the session took for this plugin's own. publish.ts
   * compares it with the account it writes as: a session that was planned around the pull
   * requests of another account knows nothing of the ones this plugin has.
   */
  author: string;
  baseRef: string;
  baseSha: string;
  /**
   * The version of Renovate the session began with. The latest one is run unless one is
   * named, and a release in the middle of a session must not change what an update is
   * checked against.
   */
  renovateVersion: string;
  /** The keys of every update Renovate found on the base branch, which work.ts compares with. */
  baseline: string[];
  /** The pull request a `fix` session is about. */
  pullRequest: SessionPullRequest | null;
  /**
   * For a `fix` session: files that git ignores and the checkout has, as paths from the root
   * of the repository, which each worktree of the session gets a copy of. A new worktree
   * holds what is committed and nothing else, and what the project runs may read more.
   */
  worktreeFiles?: string[];
  actions: Action[];
};

/** The start of the name of the temporary directory that holds a session. */
export const SESSION_DIRECTORY_PREFIX = 'dependency-updater-';

const SESSION_FILE_NAME = 'session.json';

/** The name of the directory that marks, while it exists, that a command is changing the session file. */
const SESSION_LOCK_NAME = 'session.lock';

/** How long a command waits for another one to finish changing the session, and after how long a lock is taken for left behind, in milliseconds. */
const LOCK_WAIT = 30_000;
const LOCK_STALE = 10_000;

/** The name of the file that keeps what the script that started the session printed. */
const SUMMARY_FILE_NAME = 'summary.json';

/** The name of the file in the directory of a session where stop-hook.ts counts the stops it blocked. */
export const STOP_BLOCKS_FILE_NAME = 'stop-blocks';

/** The name of the file publish.ts leaves in the directory of a session it published, which stop-hook.ts looks for. */
export const PUBLISHED_FILE_NAME = 'published';

/**
 * The markers of the comments this plugin leaves, by which later runs tell what was tried.
 * A rerun, a hand-over and the taking out of updates name the commit they were about: a
 * branch that was rebuilt since has checks that were never run a second time, and holds
 * updates nobody was asked to look at or to take out.
 */
const HAND_OVER_START = '<!-- dependency-updater:hand-over ';

export const COMMENT_MARKERS = {
  fix: '<!-- dependency-updater:attempt:fix -->',
  /** Names the commit the updates were taken out of, so that it is not looked at again. */
  isolate: (head: string): string => `<!-- dependency-updater:attempt:isolate ${head} -->`,
  handOver: (head: string): string => `${HAND_OVER_START}${head} -->`,
  /** What every hand-over starts with, whichever commit it was written for. */
  handOverStart: HAND_OVER_START,
  rerun: (head: string): string => `<!-- dependency-updater:attempt:rerun ${head} -->`,
} as const;

/** How many times a fix is tried on one isolated pull request before it is handed to a person. */
export const MAX_FIX_ATTEMPTS = 2;

const MARKER = /<!-- dependency-updater:state:v1:([A-Za-z0-9+/=]+) -->/;

/** The ids work.ts and decide.ts hand out. One of another form would name files outside the session. */
const ACTION_ID = /^a\d+$/;

export const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const isNullableString = (value: unknown): value is string | null => {
  return typeof value === 'string' || value === null;
};

export const isUpdate = (value: unknown): value is Update => {
  return isRecord(value)
    && typeof value['manager'] === 'string'
    && typeof value['datasource'] === 'string'
    && typeof value['packageFile'] === 'string'
    && typeof value['depName'] === 'string'
    && typeof value['updateType'] === 'string'
    && isNullableString(value['currentValue'])
    && isNullableString(value['currentDigest'])
    && isNullableString(value['newValue'])
    && isNullableString(value['newVersion'])
    && isNullableString(value['newDigest'])
    && isNullableString(value['sourceUrl']);
};

const isMarker = (value: unknown): value is Marker => {
  return isRecord(value)
    && value['version'] === 1
    && (value['kind'] === 'group' || value['kind'] === 'isolated')
    && typeof value['branch'] === 'string'
    && typeof value['title'] === 'string'
    && typeof value['automerge'] === 'boolean'
    && typeof value['head'] === 'string'
    && Array.isArray(value['labels'])
    && value['labels'].every((label) => typeof label === 'string')
    && Array.isArray(value['updates'])
    && value['updates'].every((update) => isUpdate(update));
};

/**
 * Writes the marker as an HTML comment. The state is compressed, because the description of
 * a pull request has a size limit and a group can hold many updates, and encoded, so that
 * nothing in it can end the comment early.
 */
export const encodeMarker = (marker: Marker): string => {
  const encoded = deflateRawSync(Buffer.from(JSON.stringify(marker), 'utf8')).toString('base64');
  return `<!-- dependency-updater:state:v1:${encoded} -->`;
};

/**
 * Reads the marker from the description of a pull request, or null when it has none: the
 * pull request is not one of this plugin, or its description was rewritten.
 */
export const decodeMarker = (body: string): Marker | null => {
  const encoded = MARKER.exec(body)?.[1];
  if (encoded === undefined) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(inflateRawSync(Buffer.from(encoded, 'base64')).toString('utf8'));
    return isMarker(value) ? value : null;
  } catch {
    // A marker that was cut off or edited says nothing that can be relied on.
    return null;
  }
};

/** The line the description ends on, before the marker. What a person or the `fix` skill wrote stands above it. */
export const FOOTER_START = '---\n<sub>Created by dependency-updater';

/** What stands around the part of a description that summarises its updates, which publish.ts writes anew each time. */
export const SUMMARY_START = '<!-- dependency-updater:summary -->';
export const SUMMARY_END = '<!-- /dependency-updater:summary -->';

/** What stands around the part of a description that says what was found out about its update, which publish.ts writes anew each time. */
export const INVESTIGATION_START = '<!-- dependency-updater:investigation -->';
export const INVESTIGATION_END = '<!-- /dependency-updater:investigation -->';

/** The part of a description between two of this plugin's markers, with the markers, or nothing. */
const blockOf = (body: string, first: string, last: string): string => {
  const start = body.indexOf(first);
  const end = body.indexOf(last, start + 1);
  return start === -1 || end === -1 ? '' : body.slice(start, end + last.length);
};

/** The part of a description that summarises its updates, with what stands around it, or nothing. */
export const summaryBlockOf = (body: string): string => blockOf(body, SUMMARY_START, SUMMARY_END);

/**
 * The notes in a description publish.ts rendered: what stands between the table of the
 * updates and the footer. They are kept when the pull request is rebuilt, because nothing
 * else holds what was found out about the update, and they are where the `fix` skill
 * starts from for an update that was held back until the code is changed.
 */
export const notesOf = (body: string): string => {
  // Without the summary of the updates, which is written anew: it stands before the table, and after it in a description from before that.
  // And without what was found out about the update where that is written in parts, which the marker holds.
  const whole = body.replaceAll('\r\n', '\n');
  const text = [summaryBlockOf(whole), blockOf(whole, INVESTIGATION_START, INVESTIGATION_END)].reduce((rest, block) => (block === '' ? rest : rest.replace(block, () => '')), whole);
  const end = text.lastIndexOf(`\n\n${FOOTER_START}`);
  const lines = end === -1 ? [] : text.slice(0, end).split('\n');
  const table = lines.findIndex((line) => line.startsWith('|'));
  if (table === -1) {
    return '';
  }
  const after = lines.findIndex((line, index) => table < index && !line.startsWith('|'));
  return after === -1 ? '' : lines.slice(after).join('\n').trim();
};

/** Puts the marker into a description: in place of the one it has, or at its end. */
export const withMarker = (body: string, marker: Marker): string => {
  const encoded = encodeMarker(marker);
  return MARKER.test(body) ? body.replace(MARKER, encoded) : `${body.trimEnd()}\n\n${encoded}\n`;
};

/** Identifies an update: the same dependency in the same file, going to the same version. */
export const updateKey = (update: Update): string => {
  return [
    update.manager,
    update.packageFile,
    update.depName,
    update.newValue ?? '',
    update.newVersion ?? '',
    update.newDigest ?? '',
  ].join('|');
};

/** Identifies a dependency wherever it is used, which is the unit that is isolated. */
export const dependencyKey = (update: Update): string => {
  return `${update.datasource}|${update.depName}`;
};

/** Identifies the version a dependency is updated to, wherever it is used. */
export const targetKey = (update: Update): string => {
  return [dependencyKey(update), update.newValue ?? '', update.newVersion ?? '', update.newDigest ?? ''].join('|');
};

/**
 * Whether an update is one of a digest: a commit an action is pinned to, or the digest
 * behind the tag of an image. Renovate also reports a `newDigest` for other updates, such
 * as the checksum of an npm package, which is written nowhere but in the lock file.
 */
const isDigestUpdate = (update: Update): boolean => {
  return update.updateType === 'digest' || update.updateType === 'pinDigest' || update.currentDigest !== null;
};

/**
 * Whether applying an update changes the file the dependency is declared in. One that only
 * moves the locked version, within the range that is declared, leaves that file alone.
 */
export const rewritesDeclaration = (update: Update): boolean => {
  return update.newValue !== update.currentValue || (isDigestUpdate(update) && update.newDigest !== update.currentDigest);
};

export const slug = (text: string): string => {
  return text.toLowerCase().replaceAll(/[^a-z0-9.]+/g, '-').replaceAll(/^[-.]+|[-.]+$/g, '');
};

/**
 * Where an update goes, in a few words: from one version to the next, to a version the lock
 * file alone moves to, or to a digest. `mark` is put around each version and digest, for a
 * place that sets them apart, such as Markdown.
 */
export const describeChange = (update: Update, mark: (version: string) => string = (version) => version): string => {
  if (update.currentValue !== update.newValue && update.newValue !== null) {
    return `${mark(update.currentValue ?? '')} → ${mark(update.newValue)}`;
  }
  if (!rewritesDeclaration(update)) {
    return `→ ${mark(update.newVersion ?? update.newValue ?? '')} (lock file)`;
  }
  const short = (digest: string | null): string => (digest ?? '').replace(/^sha\d+:/, '').slice(0, 7);
  return update.currentDigest === null
    ? `${mark(update.currentValue ?? '')} pinned to ${mark(short(update.newDigest))}`
    : `${mark(short(update.currentDigest))} → ${mark(short(update.newDigest))}`;
};

/**
 * The name of the file the page of an action is written to, by report.ts. A workflow uploads
 * the file as an artifact, which takes that name, and publish.ts finds the page of an action
 * by it among the artifacts of the run.
 */
export const reportName = (id: string): string => `dependency-updates-${id}.html`;

export const isNotesSource = (value: unknown): value is NotesSource => {
  return value === 'releases' || (CHANGELOG_FILES as readonly unknown[]).includes(value);
};

/** `owner/name` of a repository on github.com, or null for a source that is elsewhere. */
export const githubRepository = (sourceUrl: string | null): string | null => {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/.exec(sourceUrl ?? '');
  const [, owner, name] = match ?? [];
  // A name of dots would lead the request to another path than the one of a repository.
  if (owner === undefined || name === undefined || /^\.+$/.test(owner) || /^\.+$/.test(name)) {
    return null;
  }
  return `${owner}/${name}`;
};

/** Text as HTML shows it: with the characters that would be read as markup written out. */
export const escapeHtml = (text: string): string => {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll('\'', '&#39;');
};

/** The version an update leads to, the way it is written in a title: `v1.2.3`, or a short digest. */
export const displayTarget = (update: Update): string => {
  const version = update.newVersion ?? update.newValue;
  if (version !== null && update.updateType !== 'digest' && update.updateType !== 'pinDigest') {
    return /^\d/.test(version) ? `v${version}` : version;
  }
  return (update.newDigest ?? version ?? '').replace(/^sha\d+:/, '').slice(0, 7);
};

export type RunResult = {
  status: number;
  stdout: string;
  stderr: string;
};

type RunOptions = {
  cwd?: string | undefined;
  input?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
};

/**
 * Runs a command and returns what it printed, whether or not it succeeded. When the command
 * could not be started there is no output at all, only the error.
 */
export const run = (command: string, args: string[], options: RunOptions = {}): RunResult => {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    input: options.input ?? '',
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: `${result.stderr ?? ''}${result.error?.message ?? ''}`,
  };
};

const checked = (command: string, args: string[], options: RunOptions): string => {
  const result = run(command, args, options);
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed:\n${result.stderr.trim()}`);
  }
  return result.stdout;
};

export const git = (args: string[], cwd?: string): string => {
  return checked('git', args, { cwd }).trim();
};

/** Like `git`, but with the output as it is: a patch must keep its last line break. */
export const gitRaw = (args: string[], cwd?: string): string => {
  return checked('git', args, { cwd });
};

export const gh = (args: string[], input?: string): string => {
  return checked('gh', args, { input }).trim();
};

export const ghJson = <T>(args: string[]): T => {
  return JSON.parse(gh(args)) as T;
};

/** `owner/name` of the repository of the current directory, and its default branch. */
export const currentRepository = (): { name: string; defaultBranch: string; url: string } => {
  const repository = ghJson<{ nameWithOwner: string; url: string; defaultBranchRef: { name: string } | null }>(
    ['repo', 'view', '--json', 'nameWithOwner,url,defaultBranchRef'],
  );
  return { name: repository.nameWithOwner, defaultBranch: repository.defaultBranchRef?.name ?? 'main', url: repository.url };
};

/** Who opened a pull request, as `gh` reports it, or null when the account is gone. */
export type Author = { login: string } | null;

/**
 * The name of an account the way GitHub names whoever a token acts as, which is `<slug>[bot]`
 * for an App. `gh` reports an App that opened a pull request as `app/<slug>`. In lower case:
 * GitHub does not tell the cases of a name apart.
 */
export const accountName = (login: string): string => {
  const name = login.trim().toLowerCase();
  return name.startsWith('app/') ? `${name.slice('app/'.length)}[bot]` : name;
};

/** What the name of an account looks like. Anything else, such as a slug that was left empty, names nobody. */
const ACCOUNT = /^[a-z0-9][a-z0-9_-]*(?:\[bot\])?$/;

const assertAccount = (name: string, source: string): string => {
  if (!ACCOUNT.test(name)) {
    throw new Error(`"${name}", which ${source}, is not the name of an account. An App is named as its slug followed by [bot].`);
  }
  return name;
};

/** Who opened a pull request, for a message. */
const authorName = (author: Author): string => {
  return author === null || author.login === '' ? 'an account that is gone' : accountName(author.login);
};

/** Whether an account opened a pull request. The account is named as `accountName` writes it. */
export const isOpenedBy = (pullRequest: { author: Author }, account: string): boolean => {
  const login = pullRequest.author?.login ?? '';
  return ACCOUNT.test(account) && login !== '' && accountName(login) === account;
};

/**
 * The comments on a pull request that an account wrote. What was tried on a pull request is
 * read from markers in comments, and anyone who may comment can write one of those too.
 * Read through the API for issues, which names an App the way its token is named.
 */
export const commentsBy = (number: number, account: string): string[] => {
  const lines = gh(['api', '--paginate', `repos/{owner}/{repo}/issues/${number}/comments`, '--jq', '.[] | [.user.login, .body] | @json']);
  return lines.split('\n').filter((line) => line !== '').flatMap((line) => {
    const [login, body] = JSON.parse(line) as [string | null, string | null];
    return login !== null && body !== null && accountName(login) === account ? [body] : [];
  });
};

/** The account the token of this run acts as, which is the one that opens what it publishes. */
export const tokenAccount = (): string => {
  const login = gh(['api', 'graphql', '-f', 'query=query { viewer { login } }', '--jq', '.data.viewer.login']);
  if (login === '') {
    throw new Error('GitHub did not say which account the token acts as.');
  }
  return assertAccount(accountName(login), 'GitHub names as the account of the token');
};

/** The variable that names the account that publishes, for a run that reads with another token. */
const AUTHOR_VARIABLE = 'DEPENDENCY_UPDATER_AUTHOR';

/**
 * The account whose pull requests a script that only reads takes for this plugin's own. A
 * marker in a description is text that others can write, so a pull request is only one of
 * this plugin when the account that publishes opened it. That is the account of the token,
 * unless the session is published by a job with another one, which the variable then names.
 * publish.ts does not read the variable: it goes by its own token alone.
 */
export const publishingAccount = (): string => {
  const named = (process.env[AUTHOR_VARIABLE] ?? '').trim();
  return named === '' ? tokenAccount() : assertAccount(accountName(named), `${AUTHOR_VARIABLE} holds`);
};

/**
 * What is said of a pull request that carries a marker and was opened by another account,
 * to follow what names the pull request. It is also what a run reports of every pull
 * request of this plugin when it was not told which account publishes.
 */
export const strangerNote = (author: Author, account: string): string => {
  return `carries the marker of this plugin, but was opened by ${authorName(author)} and not by ${account}, so it is not taken for one of this plugin. `
    + `When ${account} is not the account that publishes, name the one that does in ${AUTHOR_VARIABLE}.`;
};

/**
 * The pull requests of this repository that a number, a URL or a branch names. A branch is
 * looked up among the open ones into the base branch, of which there is one at most:
 * anyone who may open a pull request can open another from the same branch into another
 * one, and write into it what they like. A number or a URL names one whatever it goes into,
 * and the caller decides whether that is the branch it expects.
 */
export const namedPullRequests = (value: string, base: string): { number: number; url: string; baseRefName: string }[] => {
  type Found = { number: number; url: string; baseRefName: string; isCrossRepository: boolean };
  const fields = 'number,url,baseRefName,isCrossRepository';
  // It is passed to gh, which would read a value that starts with a dash as an option.
  if (value === '' || value.startsWith('-')) {
    throw new Error(`"${value}" does not name a pull request.`);
  }
  const candidates = /^\d+$/.test(value) || /^https?:\/\//.test(value)
    ? [ghJson<Found>(['pr', 'view', value, '--json', fields])]
    : ghJson<Found[]>(['pr', 'list', '--head', value, '--base', base, '--state', 'open', '--limit', '30', '--json', fields]);
  return candidates.filter((candidate) => !candidate.isCrossRepository);
};

const sessionFile = (directory: string): string => {
  return path.join(directory, SESSION_FILE_NAME);
};

export const readSession = (directory: string): Session => {
  const value: unknown = JSON.parse(readFileSync(sessionFile(directory), 'utf8'));
  if (!isRecord(value) || value['tool'] !== 'dependency-updater' || value['version'] !== 1 || !Array.isArray(value['actions'])) {
    throw new Error(`${sessionFile(directory)} is not a session of dependency-updater.`);
  }
  // The files of an action, and the page of its pull request, are named by its id.
  const ids = new Set<string>();
  for (const action of value['actions']) {
    if (!isRecord(action) || typeof action['id'] !== 'string' || !ACTION_ID.test(action['id']) || ids.has(action['id'])) {
      throw new Error(`${sessionFile(directory)} holds an action without a valid id of its own.`);
    }
    ids.add(action['id']);
  }
  return value as Session;
};

export const writeSession = (directory: string, session: Session): void => {
  // Written beside the file and moved over it, so that a command that reads the session meanwhile reads all of it.
  const temporary = `${sessionFile(directory)}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(session, null, 2)}\n`);
  renameSync(temporary, sessionFile(directory));
};

export const sleep = (milliseconds: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

/** Whether a lock is older than the change it stands for takes: a command that was stopped left it behind. */
const isLeftBehind = (lock: string): boolean => {
  const modified = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
  return modified !== undefined && LOCK_STALE < Date.now() - modified;
};

/**
 * Removes a lock that was left behind. Only one command at a time does so, and it looks at
 * the lock again first: of two that wait, the second would otherwise remove the lock the
 * first has taken in the meantime.
 */
const removeLeftBehind = (lock: string): void => {
  const guard = `${lock}.takeover`;
  try {
    mkdirSync(guard);
  } catch (error) {
    if (!isRecord(error) || error['code'] !== 'EEXIST') {
      throw error;
    }
    // Another command is at it. A guard that was itself left behind is removed for the next try.
    if (isLeftBehind(guard)) {
      rmSync(guard, { recursive: true, force: true });
    }
    return;
  }
  try {
    if (isLeftBehind(lock)) {
      rmSync(lock, { recursive: true, force: true });
    }
  } finally {
    rmSync(guard, { recursive: true, force: true });
  }
};

/**
 * Changes the session file while no other command does. The actions of a session are
 * prepared by several agents at the same time, each of which ends with a command that
 * records its action: without this, one would write back what it read before the other wrote.
 */
export const updateSession = <T>(directory: string, change: (session: Session) => T): T => {
  const lock = path.join(directory, SESSION_LOCK_NAME);
  const deadline = Date.now() + LOCK_WAIT;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (!isRecord(error) || error['code'] !== 'EEXIST') {
        throw error;
      }
    }
    if (isLeftBehind(lock)) {
      removeLeftBehind(lock);
    } else if (deadline < Date.now()) {
      throw new Error(`Another command has been changing ${sessionFile(directory)} for too long. Run this one again.`);
    } else {
      sleep(50);
    }
  }
  try {
    const session = readSession(directory);
    const result = change(session);
    writeSession(directory, session);
    return result;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
};

/**
 * Prints what the script that starts a session found, and keeps it in the directory of the
 * session when there is one: a skill that is handed a session started before it ran reads
 * the same text from there.
 */
export const printSummary = (directory: string | null, summary: Record<string, unknown>): void => {
  const text = `${JSON.stringify(summary, null, 2)}\n`;
  if (directory !== null) {
    writeFileSync(path.join(directory, SUMMARY_FILE_NAME), text);
  }
  process.stdout.write(text);
};

/** Prints the summary of a session that was started before, as the script that started it did. */
export const reprintSummary = (directory: string, kind: Session['kind']): void => {
  const session = readSession(directory);
  if (session.kind !== kind) {
    throw new Error(`${sessionFile(directory)} is a session of kind "${session.kind}", which this script did not start.`);
  }
  process.stdout.write(readFileSync(path.join(directory, SUMMARY_FILE_NAME), 'utf8'));
};

/**
 * Hands a value to the steps that follow in a job of GitHub Actions, which is how a workflow
 * tells whether there is anything left to do, for Claude or for another workflow. Does
 * nothing anywhere else.
 */
export const setOutput = (name: string, value: string): void => {
  const file = process.env['GITHUB_OUTPUT'];
  if (file !== undefined && file !== '') {
    appendFileSync(file, `${name}=${value}\n`);
  }
};

/** The submodules a tree declares, as its `.gitmodules` file names them. */
const declaredSubmodules = (tree: string): { name: string; path: string }[] => {
  if (!existsSync(path.join(tree, '.gitmodules'))) {
    return [];
  }
  // Each entry is a key, a line break and its value, and ends with NUL. Nothing is printed when no submodule is declared.
  const listed = run('git', ['config', '--file', '.gitmodules', '--null', '--get-regexp', String.raw`^submodule\..*\.path$`], { cwd: tree });
  return listed.stdout.split('\0').flatMap((entry) => {
    const end = entry.indexOf('\n');
    if (end === -1) {
      return [];
    }
    return [{ name: entry.slice('submodule.'.length, end - '.path'.length), path: entry.slice(end + 1) }];
  });
};

/**
 * Checks out, in a worktree, the submodules that the checkout it belongs to has checked
 * out, and returns the paths of the ones that could not be: git leaves the submodules of a
 * new worktree empty. Each is cloned from the checkout, on this machine, so that nothing
 * is asked of the remote it comes from, which may need a credential that is not kept.
 * A submodule the checkout does not have is not fetched here either.
 */
const checkOutSubmodules = (checkout: string, worktree: string): string[] => {
  const missing: string[] = [];
  for (const submodule of declaredSubmodules(worktree)) {
    const source = path.join(checkout, submodule.path);
    // Only what the commit itself holds as a submodule: the file that declares them can name any path.
    // The path itself, and not a directory with a submodule somewhere inside it.
    const entry = run('git', ['ls-files', '--stage', '-z', '--', `:(literal)${submodule.path}`], { cwd: worktree });
    const held = entry.stdout.startsWith('160000 ') && entry.stdout.endsWith(`\t${submodule.path}\0`) && entry.stdout.indexOf('\0') === entry.stdout.length - 1;
    if (!held || !existsSync(path.join(source, '.git'))) {
      continue;
    }
    // Set for this command only, after whatever the environment already sets this way: the
    // address of the submodule in the configuration of the repository stays as it is.
    const first = Number(process.env['GIT_CONFIG_COUNT'] ?? '0') || 0;
    const updated = run('git', ['submodule', 'update', '--init', '--', submodule.path], {
      cwd: worktree,
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: String(first + 2),
        [`GIT_CONFIG_KEY_${first}`]: `submodule.${submodule.name}.url`,
        [`GIT_CONFIG_VALUE_${first}`]: source,
        // git does not clone a submodule from a path unless it is told that it may.
        [`GIT_CONFIG_KEY_${first + 1}`]: 'protocol.file.allow',
        [`GIT_CONFIG_VALUE_${first + 1}`]: 'always',
      },
    });
    if (updated.status === 0) {
      const nested = checkOutSubmodules(source, path.join(worktree, submodule.path));
      missing.push(...nested.map((inner) => `${submodule.path}/${inner}`));
    } else {
      // For example when the worktree is at a commit of the submodule the checkout does not have.
      // What the attempt left in the directory is removed: a submodule at another commit would count as a change of the worktree.
      const target = path.join(worktree, submodule.path);
      rmSync(target, { recursive: true, force: true });
      mkdirSync(target, { recursive: true });
      missing.push(submodule.path);
    }
  }
  return missing;
};

/**
 * A path from the root of a repository, written the one way there is, or null when it is
 * not a path that stays inside the repository: an empty one, an absolute one, or one that
 * leads out of it.
 */
export const pathWithin = (file: string): string | null => {
  if (file === '' || file.includes('\0') || path.isAbsolute(file)) {
    return null;
  }
  const normal = path.normalize(file);
  return normal === '.' || normal === '..' || normal.startsWith(`..${path.sep}`) ? null : normal;
};

/** Whether a directory is another one or lies inside it. Both are given as they are once every link is followed. */
const isInside = (parent: string, child: string): boolean => {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/**
 * Copies a file the checkout has to the same place in a worktree, and returns why when it
 * does not. Only a file that git ignores in the worktree is copied: any other would count
 * as a change of the worktree and end up in the patch of a pull request, and one the commit
 * holds is there already. The session names the file, and whoever prepares the session can
 * write to it, so nothing is read from outside the checkout or written outside the worktree.
 * The file is a path from the root of the repository, as `pathWithin` writes it.
 */
const copyIgnoredFile = (checkout: string, worktree: string, file: string): string | null => {
  try {
    const source = path.join(checkout, file);
    const found = lstatSync(source, { throwIfNoEntry: false });
    if (found === undefined) {
      return 'The checkout has no such file.';
    }
    // Not a symbolic link either: what it points to is not what was named.
    if (!found.isFile()) {
      return 'It is not a regular file in the checkout.';
    }
    if (!isInside(realpathSync(checkout), realpathSync(path.dirname(source)))) {
      return 'It lies outside the checkout, behind a symbolic link.';
    }
    // Asked with `./` in front: git takes the name as it is and not as a pattern, but would read a `:` it starts with as the start of an option.
    // git refuses a path behind a symbolic link or inside a submodule.
    const ignored = run('git', ['check-ignore', '--quiet', '--', `./${file}`], { cwd: worktree });
    if (ignored.status === 1) {
      return 'git does not ignore it at the commit of the worktree, where it would count as a change.';
    }
    if (ignored.status !== 0) {
      return `git could not say whether it ignores it at the commit of the worktree: ${ignored.stderr.trim().replaceAll(/\s+/g, ' ')}`;
    }
    const target = path.join(worktree, file);
    let existing = path.dirname(target);
    while (!existsSync(existing)) {
      existing = path.dirname(existing);
    }
    if (!isInside(realpathSync(worktree), realpathSync(existing))) {
      return 'It would be written outside the worktree, behind a symbolic link.';
    }
    mkdirSync(path.dirname(target), { recursive: true });
    // Never over a file that is there already.
    copyFileSync(source, target, constants.COPYFILE_EXCL);
    return null;
  } catch (error) {
    return errorMessage(error);
  }
};

/** What a new worktree was given besides the commit, and what it could not be given. Each is left out when it is empty. */
export type WorktreeExtras = {
  /** The files of the session that were copied from the checkout. */
  copiedFiles?: string[];
  /** The files of the session that were not, each with the reason. */
  notCopied?: { file: string; reason: string }[];
  /** The submodules that are left empty although the checkout has them. */
  missingSubmodules?: string[];
};

/**
 * Creates a worktree at a commit for the code of the project to be run in: with the
 * submodules the checkout has, and with a copy of the files the session names, which git
 * ignores and a commit therefore does not hold.
 */
export const addWorktree = (worktree: string, start: string, files: string[] = []): WorktreeExtras => {
  git(['worktree', 'add', '--detach', worktree, start]);
  const checkout = git(['rev-parse', '--show-toplevel']);
  const missingSubmodules = checkOutSubmodules(checkout, worktree);
  const copiedFiles: string[] = [];
  const notCopied: { file: string; reason: string }[] = [];
  // The session is a file that can be written by hand: what is not a list of paths names nothing to copy.
  const named: unknown[] = Array.isArray(files) ? files : [];
  const seen = new Set<string>();
  for (const entry of named) {
    const file = typeof entry === 'string' ? pathWithin(entry) : null;
    // One file is named once, however it is spelled.
    const name = file ?? String(entry);
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);
    const reason = file === null ? 'It is not a path inside the repository.' : copyIgnoredFile(checkout, worktree, file);
    if (reason === null) {
      copiedFiles.push(name);
    } else {
      notCopied.push({ file: name, reason });
    }
  }
  return {
    ...(0 < copiedFiles.length ? { copiedFiles } : {}),
    ...(0 < notCopied.length ? { notCopied } : {}),
    ...(0 < missingSubmodules.length ? { missingSubmodules } : {}),
  };
};

/** Removes the worktree of an action, if there is one. */
export const removeWorktree = (worktree: string): void => {
  // A worktree that git no longer knows is removed as a directory instead.
  if (existsSync(worktree) && run('git', ['worktree', 'remove', '--force', worktree]).status !== 0) {
    rmSync(worktree, { recursive: true, force: true });
    run('git', ['worktree', 'prune']);
  }
};

export const findAction = (session: Session, id: string): Action => {
  const action = session.actions.find((candidate) => candidate.id === id);
  if (action === undefined) {
    throw new Error(`The session has no action ${id}. Its actions: ${session.actions.map((candidate) => candidate.id).join(', ') || 'none'}.`);
  }
  return action;
};

/** The id of the action that comes after the ones there are. */
export const nextActionId = (actions: Action[]): string => {
  return `a${actions.length + 1}`;
};

/** The files of an action in the directory of a session. */
export const actionFiles = (directory: string, id: string): { patch: string; fixPatch: string; carried: string; notes: string; investigation: string; review: string; summaries: string; changes: string; begun: string; worktree: string } => {
  return {
    patch: path.join(directory, `${id}.patch`),
    fixPatch: path.join(directory, `${id}.fix.patch`),
    // What an isolated pull request holds besides its update, to put back when it is rebuilt.
    carried: path.join(directory, `${id}.carried.patch`),
    notes: path.join(directory, `${id}.notes.md`),
    // What was found out about the update of an isolated pull request, in the parts investigation.ts names: work.ts reads it when the action ends.
    investigation: path.join(directory, `${id}.investigation.json`),
    // The directory of what the review of a group is given: a file for each unit of it, with the updates to look at.
    review: path.join(directory, `${id}.review`),
    // The directory of what the review of a group found each update to change: a file for each unit, which review.ts reads.
    summaries: path.join(directory, `${id}.summaries`),
    // The directory of what changed in the dependencies the review looks at, as their maintainers describe it.
    changes: path.join(directory, `${id}.changes`),
    // What the worktree of the action was given when it was begun, for work.ts to say again when it is asked again.
    begun: path.join(directory, `${id}.begun.json`),
    worktree: path.join(directory, 'worktrees', id),
  };
};

/** The names of the dependencies of a group that its review has to look at, or none when it is done. */
export const namesToReview = (action: Action): string[] => {
  if (action.type !== 'open' || action.review === undefined || action.review.done) {
    return [];
  }
  const pending = new Set(action.review.pending);
  return [...new Set(action.updates.filter((update) => pending.has(updateKey(update))).map((update) => update.depName))];
};

/** The words before the subject of a title that follows Conventional Commits, such as `deps: `. */
export const semanticPrefix = (title: string): string => {
  return /^[a-z]+(?:\([^)]*\))?!?: /.exec(title)?.[0] ?? '';
};

/** The subject of a commit with the prefix of a title, unless it has one of its own. */
export const withSemanticPrefix = (subject: string, title: string): string => {
  return semanticPrefix(subject) === '' ? `${semanticPrefix(title)}${subject}` : subject;
};

/** The part of the name of a branch that the branches of the repository share, such as `deps/`, or nothing. */
export const branchPrefix = (branch: string): string => {
  return branch.slice(0, branch.indexOf('/') + 1);
};

/**
 * The branch of the pull request a dependency is taken out of its group into, named for the
 * dependency and the version it goes to, and for its source where that has to tell two apart.
 */
export const isolatedBranch = (groupBranch: string, update: Update, withSource = false): string => {
  return `${branchPrefix(groupBranch)}${slug(update.depName)}-${withSource ? `${slug(update.datasource)}-` : ''}${slug(displayTarget(update))}`;
};

/**
 * The action that opens a pull request for updates taken out of a group. Its title follows
 * the title of the group and its labels are the group's. It never starts out merging on its own.
 */
export const isolatedAction = (id: string, group: { title: string; labels: string[] }, branch: string, updates: Update[]): OpenAction => {
  const names = [...new Set(updates.map((update) => update.depName))];
  const [first] = updates as [Update, ...Update[]];
  const prefix = semanticPrefix(group.title);
  const subject = names.length === 1 ? `dependency ${first.depName} to ${displayTarget(first)}` : names.join(', ');
  return {
    id,
    type: 'open',
    kind: 'isolated',
    status: 'pending',
    note: null,
    branch,
    title: `${prefix}${prefix === '' ? 'Update' : 'update'} ${subject}`,
    labels: group.labels,
    automerge: false,
    updates,
    pullRequest: null,
    fixMessage: null,
  };
};

export const errorMessage = (error: unknown): string => {
  return error instanceof Error ? error.message : String(error);
};
