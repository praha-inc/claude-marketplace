/**
 * Shared by the dependency-updater scripts: the shapes of the data they hand to each other,
 * where that data lives, running `git` and `gh`, the hidden marker that carries the state of
 * a pull request, and the worktrees the work is done in.
 *
 * Nothing is remembered between runs except on GitHub: what a pull request of this plugin
 * holds is read back from the marker in its description, and what was tried on it from the
 * markers in its comments. The data directory is for one run.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
 * How the changes of a dependency between two versions bear on the repository: `affected`
 * when a change its release notes name applies to a place in the repository, `breaking` when
 * they name changes that break code and none was found to apply, `none` when they name no
 * such change, and `unknown` when there were no notes to read.
 */
export type Impact = 'affected' | 'breaking' | 'none' | 'unknown';

/** The names a repository keeps a changelog under, in the order they are looked for. */
export const CHANGELOG_FILES = ['CHANGELOG.md', 'HISTORY.md', 'History.md', 'CHANGES.md'] as const;

/**
 * A changelog of a repository, as a path from its root: the one at the root, or the one in
 * the directory of a package where a repository holds several.
 */
export type ChangelogPath = (typeof CHANGELOG_FILES)[number] | `${string}/${(typeof CHANGELOG_FILES)[number]}`;

/** Where the notes of a dependency were read: the releases of its repository on GitHub, or its changelog. */
export type NotesSource = 'releases' | ChangelogPath;

/** Whether a text is the name of a directory and nothing else, so that it stays one part of a path. */
export const isDirectoryName = (text: string): boolean => {
  return /^[\w.-]+$/.test(text) && !/^\.+$/.test(text);
};

/**
 * Whether a text is the path of a changelog as this plugin reads one: names of directories
 * and one of the names of a changelog, so that an address made of it leads to a file of
 * the repository and nowhere else.
 */
export const isChangelogPath = (text: unknown): text is ChangelogPath => {
  if (typeof text !== 'string') {
    return false;
  }
  const segments = text.split('/');
  const name = segments.pop() ?? '';
  return (CHANGELOG_FILES as readonly string[]).includes(name) && segments.every((segment) => isDirectoryName(segment));
};

/** The address of a changelog of a repository on github.com. */
export const changelogUrl = (repository: string, changelog: ChangelogPath): string => {
  return `https://github.com/${repository}/blob/HEAD/${changelog}`;
};

/** `group` holds the updates Renovate puts on one branch. `individual` holds dependencies that were taken out of a group. */
export type Kind = 'group' | 'individual';

/**
 * Why a dependency is in a pull request of its own, and not in its group. `improvement` is
 * the one reason nothing is wrong for: the new version brings a better way to write code
 * the repository has, and the pull request rewrites that code.
 */
export const REASONS = ['failed', 'implicit', 'breaking', 'deprecated', 'improvement', 'decision', 'requested'] as const;
export type Reason = (typeof REASONS)[number];

/** What the marker in the description of a pull request records. */
export type Marker = {
  version: 2;
  kind: Kind;
  updates: Update[];
  /** The commit this plugin pushed last. A head that differs means someone else pushed. */
  head: string;
  /** Whether the pull request was asked to merge on its own. */
  automerge: boolean;
  /** The pull request holds changes besides its updates. */
  fixed?: boolean;
  /** For an individual pull request: why it was taken out of its group. */
  reason?: Reason;
  /** For an individual pull request: it was opened although the scripts of the repository do not pass. */
  unresolved?: boolean;
};

/**
 * What publish.ts does with a pull request directory: `open` creates a pull request or
 * rebuilds the branch of one, `push` adds a fix to one, `rebase` moves one onto the base
 * branch, `close` closes one, `rerun` runs its failed jobs again, and `comment` leaves a
 * comment, to hand it over to a person or to answer an instruction.
 */
export type ActionType = 'open' | 'push' | 'rebase' | 'close' | 'rerun' | 'comment';

/**
 * How far a pull request directory is: `pending` is not begun, `planned` knows which updates
 * it holds and why, `built` (an individual pull request) has its fix and waits for the
 * review, `ready` can be published, and `abandoned` was given up for this run.
 */
export type Status = 'pending' | 'planned' | 'built' | 'ready' | 'abandoned';

/**
 * The release notes of one dependency, as notes.ts saved them. Dependencies that are released
 * together have the same notes, and their entries name the same file.
 */
export type NotesEntry = {
  depName: string;
  /** The version the repository has, and the one the update leads to, as Renovate wrote them. */
  from: string;
  to: string;
  updateType: string;
  /** The file the notes were saved to, as a path from the pull request directory, or null when there are none to read. */
  file: string | null;
  /** Why there is no file, or what the file leaves out. */
  note: string | null;
  /** Where the notes were read, or null when there are none. */
  source: NotesSource | null;
  /** The length of the file, in characters. */
  size: number;
};

/** The share of the release notes of a pull request that one reader reads. */
export type Unit = {
  id: string;
  dependencies: string[];
  /** The file that tells the reader what to read, as a path from the pull request directory. */
  file: string;
  /** The file the reader writes its summaries to, likewise. */
  summaryFile: string;
  /** The length of the notes of the unit, in characters. */
  size: number;
};

/** One pull request directory: everything publish.ts needs to create or change one pull request. */
export type PullRequestData = {
  /** The name of the directory, made from the branch. */
  name: string;
  action: ActionType;
  kind: Kind;
  branch: string;
  title: string;
  labels: string[];
  /** `configured`: the Renovate configuration lets every update merge on its own. `wanted`: finish.ts asks for it. */
  automerge: { configured: boolean; wanted: boolean };
  updates: Update[];
  /** For a group: the updates that were taken out of it in this run, which must not be applied with it. */
  withheld: Update[];
  /**
   * For a group: the dependencies whose rewrite to what a new version brings a person turned
   * down, by closing the pull request that held it. They are not taken out for it again.
   */
  turnedDown: string[];
  /** The pull request that is changed, or null to create one. */
  pullRequest: number | null;
  /** The head of that pull request when the data was made. */
  head: string | null;
  reason: Reason | null;
  unresolved: boolean;
  notes: NotesEntry[];
  units: Unit[];
  status: Status;
  /** Why the directory is there, why it was abandoned, or what a `close` says. */
  note: string | null;
  /** The commits in the worktree: where it started, the update, and the fix. */
  commits: { start: string | null; update: string | null; fix: string | null };
  /** The subject of the fix commit. */
  fixSubject: string | null;
  /** For a `comment`: `hand-over` gives the pull request to a person, `reply` answers an instruction. */
  comment: 'hand-over' | 'reply' | null;
  /** For a `rerun`: the workflow runs whose failed jobs are run again. */
  runs: number[];
};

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

/** What state.ts read of the pull request a `fix` run is about. */
export type FixState = {
  /** The name of the pull request directory of that pull request. */
  name: string;
  url: string;
  head: string;
  /** Whether the head is the commit this plugin pushed last. */
  untouched: boolean;
  /** Whether a person asked for something in a comment. */
  instructed: boolean;
  /** What they asked for, or null. */
  instruction: string | null;
  failingChecks: FailingCheck[];
  /** How many fixes that started from failed checks were pushed so far. */
  autoFixes: number;
  /** Whether the failed jobs of this head were already run a second time. */
  rerunDone: boolean;
  /** What decide.ts accepts for this pull request. Handing it over is always possible. */
  allowed: { rerun: boolean; fix: boolean; split: boolean; rebuild: boolean };
};

/** What a run is: written once, by plan.ts or state.ts. */
export type Run = {
  tool: 'dependency-updater';
  version: 2;
  kind: 'update' | 'fix';
  /** `owner/name`, which publish.ts compares with the repository it is run in. */
  repository: string;
  baseRef: string;
  /** The commit of the base branch every new branch of the run is built on. */
  baseSha: string;
  renovateVersion: string;
  /** The pull request a `fix` run is about. */
  pullRequest: number | null;
  fix: FixState | null;
  /** What plan.ts printed, for a run that is resumed. */
  plan?: Record<string, unknown>;
};

/** The data directory, and where the worktrees of a run go, from the root of the checkout. */
export const DATA_DIRECTORY = path.join('.claude', 'deps');
const WORKTREES_DIRECTORY = path.join('.claude', 'worktrees');
const WORKTREE_PREFIX = 'deps-';

/** The name of the worktree at the base commit, which the readers search and Renovate runs in. */
export const BASE_NAME = 'base';

/** How many fixes that start from failed checks are pushed to one pull request before it is handed to a person. */
export const MAX_AUTO_FIXES = 2;

/** What a comment starts with to give this plugin an instruction. */
export const TRIGGER = '/deps';

/**
 * The markers of the comments this plugin leaves, by which later runs tell what was tried.
 * A rerun and a hand-over name the commit they were about: a branch that changed since has
 * checks that were never run a second time, and nobody was asked to look at it.
 */
export const COMMENT_MARKERS = {
  fixAuto: '<!-- dependency-updater:fix:auto -->',
  fixRequested: '<!-- dependency-updater:fix:requested -->',
  rerun: (head: string): string => `<!-- dependency-updater:rerun ${head} -->`,
  handOver: (head: string): string => `<!-- dependency-updater:hand-over ${head} -->`,
} as const;

/**
 * Why a group is closed. It is the comment the pull request is closed with, so it is
 * Japanese, like everything this plugin writes for people to read.
 */
export const CLOSE_NOTES = {
  moved: 'このグループの更新は、すべて個別のPRに移りました。',
  gone: 'Renovateに、このグループの更新がなくなりました。',
} as const;

const MARKER = /<!-- dependency-updater:state:v2:([A-Za-z0-9+/=]+) -->/;

/** What stands around the parts of a description that publish.ts writes anew or keeps as they are. */
export const BLOCKS = {
  summary: ['<!-- dependency-updater:summary -->', '<!-- /dependency-updater:summary -->'],
  details: ['<!-- dependency-updater:details -->', '<!-- /dependency-updater:details -->'],
  fix: ['<!-- dependency-updater:latest-fix -->', '<!-- /dependency-updater:latest-fix -->'],
} as const;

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

export const isReason = (value: unknown): value is Reason => {
  return typeof value === 'string' && (REASONS as readonly string[]).includes(value);
};

const isMarker = (value: unknown): value is Marker => {
  return isRecord(value)
    && value['version'] === 2
    && (value['kind'] === 'group' || value['kind'] === 'individual')
    && typeof value['automerge'] === 'boolean'
    && typeof value['head'] === 'string'
    && Array.isArray(value['updates'])
    && value['updates'].every((update) => isUpdate(update))
    && (value['reason'] === undefined || isReason(value['reason']));
};

/**
 * Writes the marker as an HTML comment. The state is compressed, because the description of
 * a pull request has a size limit and a group can hold many updates, and encoded, so that
 * nothing in it can end the comment early.
 */
export const encodeMarker = (marker: Marker): string => {
  const encoded = deflateRawSync(Buffer.from(JSON.stringify(marker), 'utf8')).toString('base64');
  return `<!-- dependency-updater:state:v2:${encoded} -->`;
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

/** Puts the marker into a description: in place of the one it has, or at its end. */
export const withMarker = (body: string, marker: Marker): string => {
  const encoded = encodeMarker(marker);
  return MARKER.test(body) ? body.replace(MARKER, () => encoded) : `${body.trimEnd()}\n\n${encoded}\n`;
};

/** The part of a description between two of this plugin's markers, with the markers, or nothing. */
export const blockOf = (body: string, [first, last]: readonly [string, string]): string => {
  const start = body.indexOf(first);
  const end = start === -1 ? -1 : body.indexOf(last, start + first.length);
  return start === -1 || end === -1 ? '' : body.slice(start, end + last.length);
};

/** Identifies an update: the same dependency in the same file, going to the same version. */
export const updateKey = (update: Update): string => {
  return [update.manager, update.packageFile, update.depName, update.newValue ?? '', update.newVersion ?? '', update.newDigest ?? ''].join('|');
};

/** Identifies a dependency wherever it is used, which is the unit that is taken out of a group. */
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
    return `→ ${mark(update.newVersion ?? update.newValue ?? '')}（ロックファイル）`;
  }
  const short = (digest: string | null): string => (digest ?? '').replace(/^sha\d+:/, '').slice(0, 7);
  return update.currentDigest === null
    ? `${mark(update.currentValue ?? '')} を ${mark(short(update.newDigest))} に固定`
    : `${mark(short(update.currentDigest))} → ${mark(short(update.newDigest))}`;
};

/** The version an update leads to, the way it is written in a title: `v1.2.3`, or a short digest. */
export const displayTarget = (update: Update): string => {
  const version = update.newVersion ?? update.newValue;
  if (version !== null && update.updateType !== 'digest' && update.updateType !== 'pinDigest') {
    return /^\d/.test(version) ? `v${version}` : version;
  }
  return (update.newDigest ?? version ?? '').replace(/^sha\d+:/, '').slice(0, 7);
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

export const errorMessage = (error: unknown): string => {
  return error instanceof Error ? error.message : String(error);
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

/** The identity of the commits that never leave a worktree: publish.ts makes the ones that are pushed. */
export const LOCAL_IDENTITY = ['-c', 'user.name=dependency-updater', '-c', 'user.email=dependency-updater@localhost'];

/** `owner/name` of the repository of the current directory, its default branch and its address. */
export const currentRepository = (): { name: string; defaultBranch: string; url: string } => {
  const repository = ghJson<{ nameWithOwner: string; url: string; defaultBranchRef: { name: string } | null }>(
    ['repo', 'view', '--json', 'nameWithOwner,url,defaultBranchRef'],
  );
  return { name: repository.nameWithOwner, defaultBranch: repository.defaultBranchRef?.name ?? 'main', url: repository.url };
};

/**
 * The pull requests of this repository that a number, a URL or a branch names. A branch is
 * looked up among the open ones into the base branch, of which there is one at most. A
 * number or a URL names one whatever it goes into, and the caller decides whether that is
 * the branch it expects.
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

/** The comments on a pull request, as their texts. What was tried on it is read from the markers in them. */
export const commentsOf = (number: number): string[] => {
  const lines = gh(['api', '--paginate', `repos/{owner}/{repo}/issues/${number}/comments`, '--jq', '.[] | .body | @json']);
  return lines.split('\n').filter((line) => line !== '').flatMap((line) => {
    const body: unknown = JSON.parse(line);
    return typeof body === 'string' ? [body] : [];
  });
};

export const sleep = (milliseconds: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

/** Whether the script runs in a job of GitHub Actions, where nothing is left behind to tidy up. */
export const inWorkflow = (): boolean => process.env['GITHUB_ACTIONS'] === 'true';

/**
 * Hands a value to the steps that follow in a job of GitHub Actions, which is how a workflow
 * tells whether there is anything left to do. Does nothing anywhere else.
 */
export const setOutput = (name: string, value: string): void => {
  const file = process.env['GITHUB_OUTPUT'];
  if (file !== undefined && file !== '') {
    appendFileSync(file, `${name}=${value.replaceAll(/[\r\n]+/g, ' ')}\n`);
  }
};

export const print = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
};

/**
 * The root of the checkout a run belongs to. A script is also started from inside one of
 * the worktrees of the run, which lie under that root and are checkouts themselves.
 */
export const checkoutRoot = (): string => {
  const top = git(['rev-parse', '--show-toplevel']);
  const parent = path.dirname(top);
  const inside = path.basename(top).startsWith(WORKTREE_PREFIX) && parent.endsWith(`${path.sep}${WORKTREES_DIRECTORY}`);
  return inside ? path.dirname(path.dirname(parent)) : top;
};

export const dataDirectory = (root: string): string => path.join(root, DATA_DIRECTORY);

/**
 * The name of a pull request directory as it may be written: what `slug` makes, and so never
 * a path that leads elsewhere. The names come from arguments and from files.
 */
export const assertName = (name: unknown): string => {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/.test(name) || name.includes('..') || name === BASE_NAME) {
    throw new Error(`"${String(name)}" is not the name of a pull request directory.`);
  }
  return name;
};

export const pullRequestDirectory = (root: string, name: string): string => path.join(dataDirectory(root), assertName(name));

/** Where the worktree of a pull request directory is, or the one at the base commit. Outside the data directory, so that the data can be uploaded as it is. */
export const worktreePath = (root: string, name: string): string => {
  return path.join(root, WORKTREES_DIRECTORY, `${WORKTREE_PREFIX}${name === BASE_NAME ? BASE_NAME : assertName(name)}`);
};

/** The files of a pull request directory. */
export const filesOf = (root: string, name: string): { directory: string; data: string; notes: string; units: string; summaries: string; plan: string; details: string; patches: string; updatePatch: string; fixPatch: string; page: string; description: string; logs: string; instruction: string; worktree: string } => {
  const directory = pullRequestDirectory(root, name);
  return {
    directory,
    data: path.join(directory, 'pr.json'),
    notes: path.join(directory, 'notes'),
    units: path.join(directory, 'units'),
    summaries: path.join(directory, 'summaries'),
    plan: path.join(directory, 'plan.md'),
    details: path.join(directory, 'details.json'),
    patches: path.join(directory, 'patches'),
    updatePatch: path.join(directory, 'patches', '0001-update.patch'),
    fixPatch: path.join(directory, 'patches', '0002-fix.patch'),
    description: path.join(directory, 'description.md'),
    page: path.join(directory, 'page.html'),
    logs: path.join(directory, 'logs'),
    instruction: path.join(directory, 'instruction.md'),
    worktree: worktreePath(root, name),
  };
};

/** Writes a file beside its place and moves it there, so that a command that reads it meanwhile reads all of it. */
export const writeJson = (file: string, value: unknown): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, file);
};

const runFile = (root: string): string => path.join(dataDirectory(root), 'run.json');

export const hasRun = (root: string): boolean => existsSync(runFile(root));

export const readRun = (root: string): Run => {
  const file = runFile(root);
  if (!existsSync(file)) {
    throw new Error(`There is no run in ${dataDirectory(root)}. Start one with plan.ts (to update) or state.ts (to fix).`);
  }
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!isRecord(value) || value['tool'] !== 'dependency-updater' || value['version'] !== 2) {
    throw new Error(`${file} is not a run of this version of dependency-updater.`);
  }
  return value as Run;
};

export const writeRun = (root: string, value: Run): void => {
  writeJson(runFile(root), value);
};

export const readPullRequest = (root: string, name: string): PullRequestData => {
  const { data } = filesOf(root, name);
  if (!existsSync(data)) {
    const names = listNames(root);
    throw new Error(`There is no pull request directory "${name}". The ones of this run: ${names.join(', ') || 'none'}.`);
  }
  const value: unknown = JSON.parse(readFileSync(data, 'utf8'));
  if (!isRecord(value) || value['name'] !== name || !Array.isArray(value['updates'])) {
    throw new Error(`${data} is not the data of the pull request directory "${name}".`);
  }
  // Data that was written before there was such a list holds none.
  const turnedDown = Array.isArray(value['turnedDown']) ? value['turnedDown'].filter((entry): entry is string => typeof entry === 'string') : [];
  return { ...(value as PullRequestData), turnedDown };
};

export const writePullRequest = (root: string, data: PullRequestData): void => {
  writeJson(filesOf(root, data.name).data, data);
};

/** The names of the pull request directories of a run, in the order of their names. */
export const listNames = (root: string): string[] => {
  const directory = dataDirectory(root);
  if (!existsSync(directory)) {
    return [];
  }
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(directory, entry.name, 'pr.json')))
    .map((entry) => entry.name)
    .toSorted();
};

export const listPullRequests = (root: string): PullRequestData[] => {
  return listNames(root).map((name) => readPullRequest(root, name));
};

/** A new pull request directory, with what every one starts as. */
export const newPullRequest = (given: Pick<PullRequestData, 'name' | 'action' | 'kind' | 'branch' | 'title' | 'labels' | 'updates'> & Partial<PullRequestData>): PullRequestData => {
  return {
    automerge: { configured: false, wanted: false },
    withheld: [],
    turnedDown: [],
    pullRequest: null,
    head: null,
    reason: null,
    unresolved: false,
    notes: [],
    units: [],
    status: 'pending',
    note: null,
    commits: { start: null, update: null, fix: null },
    fixSubject: null,
    comment: null,
    runs: [],
    ...given,
  };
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
 */
const checkOutSubmodules = (checkout: string, worktree: string): string[] => {
  const missing: string[] = [];
  for (const submodule of declaredSubmodules(worktree)) {
    const source = path.join(checkout, submodule.path);
    // Only what the commit itself holds as a submodule: the file that declares them can name any path.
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
 * holds is there already. Nothing is read from outside the checkout or written outside the
 * worktree.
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
    // Asked with `./` in front: git takes the name as it is and not as a pattern.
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
  copiedFiles?: string[];
  notCopied?: { file: string; reason: string }[];
  missingSubmodules?: string[];
};

/**
 * Creates a detached worktree at a commit for the code of the project to be run in: with
 * the submodules the checkout has, and with a copy of the named files, which git ignores
 * and a commit therefore does not hold.
 */
export const addWorktree = (root: string, worktree: string, start: string, files: string[] = []): WorktreeExtras => {
  mkdirSync(path.dirname(worktree), { recursive: true });
  git(['worktree', 'add', '--detach', worktree, start], root);
  const missingSubmodules = checkOutSubmodules(root, worktree);
  const copiedFiles: string[] = [];
  const notCopied: { file: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const entry of files) {
    const file = pathWithin(entry);
    // One file is named once, however it is spelled.
    const name = file ?? entry;
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);
    const reason = file === null ? 'It is not a path inside the repository.' : copyIgnoredFile(root, worktree, file);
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

/** Removes a worktree, if there is one. */
export const removeWorktree = (root: string, worktree: string): void => {
  // A worktree that git no longer knows is removed as a directory instead.
  if (existsSync(worktree) && run('git', ['worktree', 'remove', '--force', worktree], { cwd: root }).status !== 0) {
    rmSync(worktree, { recursive: true, force: true });
    run('git', ['worktree', 'prune'], { cwd: root });
  }
};

/** Removes every worktree of a run: the ones of its pull request directories, and the one at the base commit. */
export const removeWorktrees = (root: string): void => {
  const directory = path.join(root, WORKTREES_DIRECTORY);
  if (!existsSync(directory)) {
    return;
  }
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith(WORKTREE_PREFIX)) {
      removeWorktree(root, path.join(directory, entry.name));
    }
  }
  run('git', ['worktree', 'prune'], { cwd: root });
};

/** The paths that differ from HEAD in a worktree, tracked or not. */
export const changedFiles = (worktree: string): string[] => {
  // Separated by NUL, which leaves the paths as they are: otherwise git quotes the unusual ones.
  // A submodule counts when it is at another commit, and not for what running the project left inside it.
  const entries = gitRaw(['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=dirty'], worktree).split('\0');
  const files: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] ?? '';
    if (entry === '') {
      continue;
    }
    files.push(entry.slice(3));
    // A rename or a copy is followed by the path it came from, which is not a changed file of its own.
    if (/^[RC]|^.[RC]/.test(entry)) {
      index += 1;
    }
  }
  return files;
};

/** The words before the subject of a title that follows Conventional Commits, such as `deps: `. */
export const semanticPrefix = (title: string): string => {
  return /^[a-z]+(?:\([^)]*\))?!?: /.exec(title)?.[0] ?? '';
};

/** The subject of a commit with the prefix of a title, unless it has one of its own. */
export const withSemanticPrefix = (subject: string, title: string): string => {
  return semanticPrefix(subject) === '' ? `${semanticPrefix(title)}${subject}` : subject;
};

/** The part of the name of a branch that the branches of the repository share, such as `renovate/`, or nothing. */
export const branchPrefix = (branch: string): string => {
  return branch.slice(0, branch.indexOf('/') + 1);
};

/**
 * The branch of the pull request a dependency is taken out of its group into, named for the
 * dependency and the version it goes to, and for its source where that has to tell two apart.
 */
export const individualBranch = (groupBranch: string, update: Update, withSource = false): string => {
  return `${branchPrefix(groupBranch)}${slug(update.depName)}-${withSource ? `${slug(update.datasource)}-` : ''}${slug(displayTarget(update))}`;
};

/** The title of an individual pull request, which follows the title of the group its dependencies come from. */
export const individualTitle = (groupTitle: string, updates: Update[]): string => {
  const names = [...new Set(updates.map((update) => update.depName))];
  const [first] = updates as [Update, ...Update[]];
  const prefix = semanticPrefix(groupTitle);
  const subject = names.length === 1 ? `dependency ${first.depName} to ${displayTarget(first)}` : names.join(', ');
  return `${prefix}${prefix === '' ? 'Update' : 'update'} ${subject}`;
};

/** The names of the lock files a commit that only updates dependencies may change. */
export const LOCK_FILES = new Set([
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

export const isLockFile = (file: string): boolean => LOCK_FILES.has(path.basename(file));

/** Runs the body of a script, prints what goes wrong for whoever started it, and returns the status to exit with. */
export const main = async (body: () => number | Promise<number>): Promise<number> => {
  try {
    return await body();
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};
