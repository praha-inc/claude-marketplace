/**
 * Shared by the pr-rebaser scripts: running `git` and `gh`, asking GitHub, what a job of
 * GitHub Actions is handed, the data a resolution is passed on as, and the mechanical merge
 * every check of a resolution starts from.
 *
 * Nothing is remembered between runs except on GitHub: which pull requests wait is read
 * from GitHub each time, and what was tried on one from the markers in its comments. The
 * data directory is for one run.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Where the job that resolves leaves its result: a directory of the runner that lasts as long
 * as the job, outside the checkout, so that nothing of it is ever a file of the repository.
 * The step that runs Claude finds it the same way, from what the runner sets for every step.
 */
export const dataDirectory = (): string => {
  const temporary = process.env['RUNNER_TEMP'] ?? '';
  if (temporary === '') {
    throw new Error('RUNNER_TEMP is not set, which names the temporary directory of the runner. This script is for a job of GitHub Actions.');
  }
  return path.join(temporary, 'pr-rebaser', 'data');
};

/** The ref the resolved commits are kept under, in the checkout and in the bundle. */
export const RESOLVED_REF = 'refs/pr-rebaser/resolved';

/** The name of the bundle that holds the resolved commits, in the data directory. */
export const BUNDLE_FILE = 'resolved.bundle';

/** More conflicted files than this are left to a person. */
export const MAX_CONFLICTED_FILES = 20;

/** How many pull requests of the repository are read at most. */
export const MAX_PULL_REQUESTS = 300;

/** How often GitHub is asked again whether a pull request conflicts, and how long is waited in between. */
export const MERGEABLE_ATTEMPTS = 3;
export const MERGEABLE_WAIT = 2000;

/** How many of the last comments of a pull request are searched for the record of a resolution that was given up. */
export const MARKER_COMMENTS = 100;

/** A commit as git names it in full. */
export const COMMIT = /^[0-9a-f]{40}$/;

/**
 * The record that a resolution was given up for one head of a pull request. A later run
 * does not try that head again.
 */
export const gaveUpMarker = (head: string): string => `<!-- pr-rebaser:gave-up:${head} -->`;

/**
 * The record that GitHub refused to rebase one head of a pull request, for another reason
 * than a conflict. A later run does not choose that head again.
 */
export const refusedMarker = (head: string): string => `<!-- pr-rebaser:refused:${head} -->`;

export const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

/** Like `git`, but with the output as it is: a list that NUL separates must keep every byte. */
export const gitRaw = (args: string[], cwd?: string): string => {
  return checked('git', args, { cwd });
};

/** The environment of a command that acts as someone else than the job: with that token in place of the one of the job. */
export const withToken = (token: string): NodeJS.ProcessEnv => ({ ...process.env, GH_TOKEN: token });

export const gh = (args: string[], options: { input?: string | undefined; token?: string | undefined } = {}): string => {
  return checked('gh', args, { input: options.input, env: options.token === undefined ? undefined : withToken(options.token) }).trim();
};

export type GraphqlAnswer = {
  data: Record<string, unknown> | null;
  /** What GitHub said went wrong, one message for each error. Empty when nothing did. */
  errors: string[];
};

/**
 * Asks the GraphQL API of GitHub and returns what it answered, errors included: a mutation
 * that GitHub refuses is an answer the caller reads, not a failure of the script.
 */
export const graphql = (query: string, variables: Record<string, unknown>, token?: string): GraphqlAnswer => {
  const result = run('gh', ['api', 'graphql', '--input', '-'], {
    input: JSON.stringify({ query, variables }),
    env: token === undefined ? undefined : withToken(token),
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    parsed = undefined;
  }
  if (!isRecord(parsed)) {
    throw new Error(`GitHub did not answer the request:\n${result.stderr.trim()}`);
  }
  const errors = Array.isArray(parsed['errors'])
    ? parsed['errors'].map((error) => (isRecord(error) && typeof error['message'] === 'string' ? error['message'] : 'no message'))
    : [];
  return { data: isRecord(parsed['data']) ? parsed['data'] : null, errors };
};

/** Like `graphql`, for a request that must succeed: a query. */
export const query = (text: string, variables: Record<string, unknown>, token?: string): Record<string, unknown> => {
  const answer = graphql(text, variables, token);
  if (0 < answer.errors.length || answer.data === null) {
    throw new Error(`GitHub refused a query: ${answer.errors.join(' / ') || 'no data'}`);
  }
  return answer.data;
};

/** The value at a path of what GitHub answered, or undefined when the answer has no such place. */
export const at = (value: unknown, ...keys: string[]): unknown => {
  let current = value;
  for (const key of keys) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[key];
  }
  return current;
};

export const textAt = (value: unknown, ...keys: string[]): string => {
  const found = at(value, ...keys);
  return typeof found === 'string' ? found : '';
};

export const listAt = (value: unknown, ...keys: string[]): unknown[] => {
  const found = at(value, ...keys);
  return Array.isArray(found) ? found : [];
};

/** `owner/name` of the repository the job runs for, in its two parts. */
export const repositoryOf = (): { owner: string; name: string; full: string } => {
  const full = process.env['GITHUB_REPOSITORY'] ?? '';
  const [owner, name, ...rest] = full.split('/');
  if (owner === undefined || name === undefined || owner === '' || name === '' || 0 < rest.length) {
    throw new Error('GITHUB_REPOSITORY does not name a repository as owner/name.');
  }
  return { owner, name, full };
};

/** Whether two names are the same label. GitHub tells labels apart without regard to case. */
export const sameLabel = (first: string, second: string): boolean => first.toLowerCase() === second.toLowerCase();

/** What the event that started the workflow says about the pull request it is about. */
export type EventPullRequest = {
  number: number;
  /** The head the pull request had when the event came about. */
  head: string;
  /** What happened to the pull request, such as `labeled`. */
  action: string;
  /** The label that was put on, for `labeled`. */
  label: string;
  /** Whether a bot did it, such as the GitHub App of this plugin, and not a person. */
  byBot: boolean;
};

/**
 * The pull request the event that started the workflow is about. Which pull request a run
 * rebases, resolves and pushes to is read here, in each job anew: the event is the same for
 * every job of a run, and no job can change it for another.
 */
export const eventPullRequest = (): EventPullRequest => {
  const file = process.env['GITHUB_EVENT_PATH'] ?? '';
  let event: unknown;
  try {
    event = file === '' ? undefined : JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    event = undefined;
  }
  const number = at(event, 'pull_request', 'number');
  const head = textAt(event, 'pull_request', 'head', 'sha');
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0 || !COMMIT.test(head)) {
    throw new Error('The event that started the workflow names no pull request. This action is for a job that starts when the label is put on a pull request: `pull_request_target` with the type `labeled`.');
  }
  return { number, head, action: textAt(event, 'action'), label: textAt(event, 'label', 'name'), byBot: textAt(event, 'sender', 'type') === 'Bot' };
};

/**
 * Puts the label on a pull request, which starts the run that rebases it. It has to be done
 * with a token of the GitHub App: what the token of a job does starts no workflow. A pull
 * request that carries the label already has it taken off first, because a label that is on
 * starts nothing when it is put on again. The run takes the label off as soon as it begins,
 * so one that is still on belongs to a run that has not begun, or never did.
 */
export const putLabel = (repository: string, number: number, label: string, carried: boolean, token?: string): void => {
  const labels = `repos/${repository}/issues/${number}/labels`;
  if (carried) {
    // The run it started may have taken it off since the pull request was read: then it is off, which is what was wanted.
    run('gh', ['api', '--method', 'DELETE', `${labels}/${encodeURIComponent(label)}`, '--silent'], { env: token === undefined ? undefined : withToken(token) });
  }
  const now = gh(['api', '--method', 'POST', labels, '--input', '-', '--jq', '.[].name'], { input: JSON.stringify({ labels: [label] }), token });
  if (!now.split('\n').some((name) => sameLabel(name, label))) {
    throw new Error(`GitHub did not put the label "${label}" on #${number}. Create the label in the repository.`);
  }
};

/** Takes the label off a pull request. */
export const takeLabel = (repository: string, number: number, label: string, token?: string): void => {
  gh(['api', '--method', 'DELETE', `repos/${repository}/issues/${number}/labels/${encodeURIComponent(label)}`, '--silent'], { token });
};

export const sleep = (milliseconds: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

/** Appends a value to a file of GitHub Actions, in the form that keeps its lines. Does nothing outside a job. */
const append = (variable: string, name: string, value: string): void => {
  const file = process.env[variable];
  if (file === undefined || file === '') {
    return;
  }
  const delimiter = `pr-rebaser-${randomUUID()}`;
  appendFileSync(file, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
};

/** Hands a value to the steps that follow in a job, and to the jobs that follow when the workflow passes it on. */
export const setOutput = (name: string, value: string): void => append('GITHUB_OUTPUT', name, value);

/** Sets a variable in the environment of the steps that follow in a job. */
export const setEnvironment = (name: string, value: string): void => append('GITHUB_ENV', name, value);

/** Adds to the summary of the job, which GitHub shows on the page of the run. */
export const addSummary = (markdown: string): void => {
  const file = process.env['GITHUB_STEP_SUMMARY'];
  if (file !== undefined && file !== '') {
    appendFileSync(file, `${markdown}\n`);
  }
};

/** A line GitHub Actions shows on the page of the run. The text is one line, with what would end the command written out. */
const annotate = (level: 'notice' | 'warning' | 'error', text: string): void => {
  const escaped = text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  process.stdout.write(`::${level} title=pr-rebaser::${escaped}\n`);
};

export const notice = (text: string): void => annotate('notice', text);
export const warning = (text: string): void => annotate('warning', text);

export const print = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
};

/** Writes a file beside its place and moves it there, so that whoever reads it meanwhile reads all of it. */
export const writeJson = (file: string, value: unknown): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, file);
};

export const readJson = (file: string): unknown => {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
};

/** What the job that resolves is asked to do, written by prepare.ts for the skill, for result.ts and for the job that pushes. */
export type Task = {
  tool: 'pr-rebaser';
  repository: string;
  pullRequest: number;
  /** The head of the pull request the resolution starts from. */
  head: string;
  /** The commit of the base branch the pull request is moved onto. */
  base: string;
  /** The files a mechanical merge of the two conflicts in: the only ones a resolution may change. */
  conflicts: string[];
};

export const isTask = (value: unknown): value is Task => {
  return isRecord(value)
    && value['tool'] === 'pr-rebaser'
    && typeof value['repository'] === 'string'
    && typeof value['pullRequest'] === 'number'
    && typeof value['head'] === 'string' && COMMIT.test(value['head'])
    && typeof value['base'] === 'string' && COMMIT.test(value['base'])
    && Array.isArray(value['conflicts'])
    && value['conflicts'].every((file) => typeof file === 'string');
};

/** The task in a data directory, or null when it holds none that can be read. */
export const readTask = (directory: string): Task | null => {
  let value: unknown;
  try {
    value = readJson(path.join(directory, 'task.json'));
  } catch {
    return null;
  }
  return isTask(value) ? value : null;
};

/** One check the resolution was tried with, in the words of whoever ran it. */
export type CheckNote = { command: string; result: string };

/** How one conflicted file was resolved, in Japanese, for the comment on the pull request. */
export type FileNote = { path: string; resolution: string };

/**
 * What the job that resolves hands on. `stale` says the pull request or its base branch
 * moved before anything was tried: nothing is done about it, and the next run looks again.
 */
export type Result
  = | { status: 'resolved'; head: string; files: FileNote[]; checks: CheckNote[] }
    | { status: 'gave-up'; reason: string; checks: CheckNote[] }
    | { status: 'stale'; reason: string };

const noteList = <T>(value: unknown, read: (entry: Record<string, unknown>) => T | null): T[] => {
  return Array.isArray(value) ? value.flatMap((entry) => (isRecord(entry) ? [read(entry)] : [])).filter((entry) => entry !== null) : [];
};

/** The notes on the checks, from data that anyone may have written: what is no note is left out. */
export const checkNotes = (value: unknown): CheckNote[] => {
  return noteList(value, (entry) => {
    return typeof entry['command'] === 'string' && typeof entry['result'] === 'string' ? { command: entry['command'], result: entry['result'] } : null;
  });
};

/** The notes on the files, likewise. */
export const fileNotes = (value: unknown): FileNote[] => {
  return noteList(value, (entry) => {
    return typeof entry['path'] === 'string' && typeof entry['resolution'] === 'string' ? { path: entry['path'], resolution: entry['resolution'] } : null;
  });
};

/** The result in a data directory, or null when it holds none that can be read. */
export const readResult = (directory: string): Result | null => {
  let value: unknown;
  try {
    value = readJson(path.join(directory, 'result.json'));
  } catch {
    return null;
  }
  if (!isRecord(value)) {
    return null;
  }
  switch (value['status']) {
    case 'resolved': {
      return typeof value['head'] === 'string' && COMMIT.test(value['head'])
        ? { status: 'resolved', head: value['head'], files: fileNotes(value['files']), checks: checkNotes(value['checks']) }
        : null;
    }
    case 'gave-up': {
      return { status: 'gave-up', reason: typeof value['reason'] === 'string' ? value['reason'] : '', checks: checkNotes(value['checks']) };
    }
    case 'stale': {
      return { status: 'stale', reason: typeof value['reason'] === 'string' ? value['reason'] : '' };
    }
    default: {
      return null;
    }
  }
};

export const writeResult = (directory: string, result: Result): void => {
  writeJson(path.join(directory, 'result.json'), result);
};

/** What merging two commits without anyone deciding anything gives: a tree, and the files that conflict in it. */
export type MechanicalMerge = {
  tree: string;
  conflicts: string[];
};

/**
 * Merges the head of a pull request into its base the way git does it alone, without a
 * working tree. The files that conflict hold the markers of the conflict in the tree, and
 * every other file is what a rebase without mistakes ends up with.
 */
export const mechanicalMerge = (base: string, head: string, cwd?: string): MechanicalMerge => {
  // Separated by NUL, which leaves the paths as they are. The status says whether anything conflicts.
  const merged = run('git', ['merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', base, head], { cwd });
  if (merged.status !== 0 && merged.status !== 1) {
    throw new Error(`git could not merge ${head} into ${base}:\n${merged.stderr.trim()}`);
  }
  const [tree, ...files] = merged.stdout.split('\0');
  if (tree === undefined || !COMMIT.test(tree)) {
    throw new Error(`git named no tree for the merge of ${head} into ${base}.`);
  }
  return { tree, conflicts: [...new Set(files.filter((file) => file !== ''))].toSorted() };
};

/**
 * The name of a file as a comment on a pull request may show it between backticks. A name is
 * whatever a commit says, and one of a resolution was written by a job that ran code of the
 * dependencies: nothing in it may end the code it is shown as, start a line, or be read as a
 * marker of this plugin.
 */
export const shownPath = (file: string): string => {
  const cut = file.length <= 200 ? file : `${file.slice(0, 200)}…`;
  return cut.replaceAll(/\p{Cc}/gu, '?').replaceAll('`', '\'').replaceAll('<!--', '&lt;!--').replaceAll('-->', '--&gt;');
};

/** Whether a file belongs to what GitHub runs or reads on its own: the workflows and everything beside them. */
export const isGithubFile = (file: string): boolean => file === '.github' || file.startsWith('.github/');

/** The paths that differ between two trees, with a rename counted as the two files it is. */
export const differingPaths = (from: string, to: string, cwd?: string): string[] => {
  return gitRaw(['diff-tree', '-r', '--no-renames', '--name-only', '-z', from, to], cwd).split('\0').filter((file) => file !== '');
};

/** What a commit says besides its tree and its parents. */
export type CommitFacts = {
  commit: string;
  tree: string;
  parents: string[];
  /** The author as the commit writes it: a name, an address, and the time with its zone. */
  author: string;
  message: string;
};

/** Reads a commit as it is stored, so that nothing is compared in a form git made up for the reader. */
export const commitFacts = (commit: string, cwd?: string): CommitFacts => {
  const raw = gitRaw(['cat-file', 'commit', commit], cwd);
  const end = raw.indexOf('\n\n');
  const headers = (end === -1 ? raw : raw.slice(0, end)).split('\n');
  const header = (name: string): string[] => headers.filter((line) => line.startsWith(`${name} `)).map((line) => line.slice(name.length + 1));
  const [tree] = header('tree');
  const [author] = header('author');
  if (tree === undefined || author === undefined) {
    throw new Error(`${commit} is not a commit that can be read.`);
  }
  return { commit, tree, parents: header('parent'), author, message: end === -1 ? '' : raw.slice(end + 2) };
};

/** The commits one commit has and another lacks, oldest first, in the order a rebase replays them. */
export const commitsBetween = (base: string, tip: string, cwd?: string): string[] => {
  return git(['rev-list', '--reverse', '--topo-order', `${base}..${tip}`], cwd).split('\n').filter((line) => line !== '');
};

/** Whether a text file still holds the start or the end of a conflict git marked. */
export const hasConflictMarkers = (content: string): boolean => {
  // A file with a NUL in it is not text, and nothing in it is a marker.
  return !content.includes('\0') && /^(?:<{7}|>{7})(?: |\r?$)/m.test(content);
};

/** Runs the body of a script, prints what goes wrong for whoever started it, and returns the status to exit with. */
export const main = async (body: () => number | Promise<number>): Promise<number> => {
  try {
    return await body();
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};
