/**
 * Asks Renovate which dependencies of a directory can be updated, and how its configuration
 * wants them put together: which updates share a branch, what the pull request is called,
 * which labels it gets and whether it merges on its own.
 *
 * Renovate is run with its `local` platform, which reads the files of the directory and
 * changes nothing. Its report file lists the updates, but not the branches they belong to
 * or the settings of those branches. Renovate works those out all the same, and logs them
 * at trace level. The whole trace log is hundreds of megabytes, so the two messages that
 * are needed are raised to info level with `logLevelRemap` (renovate-global.json), and the
 * log is read line by line as it is written.
 *
 * Those messages are not an interface Renovate promises to keep, and the latest version of
 * Renovate is run unless one is named. So a run whose report lists updates while the log
 * names no branch is treated as a failure rather than as "nothing to update", and a session
 * keeps to the version it began with.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { isAppliedByScript, isRecord, run, updateKey } from './shared.ts';

import type { Update } from './shared.ts';

/** A version as it is published, and not a tag or a range that stands for one. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export const isExactVersion = (value: unknown): value is string => {
  return typeof value === 'string' && EXACT_VERSION.test(value);
};

let resolvedVersion: string | undefined;

/**
 * The version of Renovate this process runs: the one the environment variable names, and
 * the latest one otherwise. A tag or a range is looked up once and stands for one version
 * from then on, so that everything a process does is done with the same Renovate.
 */
export const renovateVersion = (): string => {
  if (resolvedVersion !== undefined) {
    return resolvedVersion;
  }
  const wanted = (process.env['DEPENDENCY_UPDATER_RENOVATE_VERSION'] ?? '').trim() || 'latest';
  if (EXACT_VERSION.test(wanted)) {
    resolvedVersion = wanted;
    return resolvedVersion;
  }
  const result = run('npm', ['view', `renovate@${wanted}`, 'version', '--json']);
  let found: unknown;
  try {
    found = JSON.parse(result.stdout);
  } catch {
    found = undefined;
  }
  // A range matches several versions, which npm lists from the oldest to the newest.
  const version: unknown = Array.isArray(found) ? found.at(-1) : found;
  if (result.status !== 0 || !isExactVersion(version)) {
    throw new Error(`The version of Renovate that "${wanted}" stands for could not be looked up with npm:\n${result.stderr.trim() || result.stdout.trim()}`);
  }
  resolvedVersion = version;
  return resolvedVersion;
};

const GLOBAL_CONFIG = path.join(import.meta.dirname, 'renovate-global.json');

const BRANCH_MESSAGE = 'generateBranchConfig';
const TITLE_MESSAGE_PREFIX = 'prTitle: ';
/** The message Renovate ends its work on a repository with, at info level, with how it went. */
const FINISHED_MESSAGE = 'Repository finished';
/** The level from which Renovate's log lines are warnings. */
const WARNING_LEVEL = 40;
/** A subject that follows Conventional Commits, such as `deps: update something`. */
const SEMANTIC_SUBJECT = /^[a-z]+(?:\([^)]*\))?!?: \S/;

export type DetectedBranch = {
  branchName: string;
  title: string;
  groupName: string | null;
  /** Whether every update on the branch may merge on its own. One that may not holds back the rest. */
  automerge: boolean;
  labels: string[];
  updates: Update[];
};

/**
 * One place a file under `.github/` declares a dependency that can be updated, as Renovate
 * describes it for its own code that rewrites the file. It is handed to replace.ts and kept
 * nowhere: it holds the whole configuration of the update, which is large and not ours to
 * write into a session.
 */
export type Replacement = {
  update: Update;
  upgrade: Record<string, unknown>;
};

export type Detection = {
  renovateVersion: string;
  branches: DetectedBranch[];
  /** What replace.ts needs to apply the updates of files under `.github/`. */
  replacements: Replacement[];
  /** Branches Renovate would create that this plugin leaves alone, and why. */
  ignored: { branchName: string; reason: string }[];
  /** Dependencies Renovate found and did not look up, with its reason. */
  skipped: { packageFile: string; depName: string; reason: string }[];
  /** The warnings and errors Renovate logged. */
  problems: string[];
};

const stringOrNull = (value: unknown): string | null => {
  return typeof value === 'string' ? value : null;
};

/**
 * The token Renovate uses to look up releases on github.com, which it needs for GitHub
 * Actions and for presets it loads from a repository. It is only ever passed to Renovate.
 */
const githubToken = (): string | undefined => {
  for (const name of ['GITHUB_COM_TOKEN', 'RENOVATE_GITHUB_COM_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']) {
    const value = process.env[name];
    if (value !== undefined && value !== '') {
      return value;
    }
  }
  const result = run('gh', ['auth', 'token']);
  return result.status === 0 && result.stdout.trim() !== '' ? result.stdout.trim() : undefined;
};

/**
 * Whether the recent commits follow Conventional Commits. Renovate decides this from the
 * history of the repository when its configuration does not say, but on the `local`
 * platform it always decides against, and its titles would lose their prefix.
 */
const usesSemanticCommits = (directory: string): boolean => {
  const result = run('git', ['log', '--no-merges', '-n', '20', '--format=%s'], { cwd: directory });
  if (result.status !== 0) {
    return false;
  }
  const subjects = result.stdout.split('\n').filter((subject) => subject !== '');
  const semantic = subjects.filter((subject) => SEMANTIC_SUBJECT.test(subject));
  return 0 < subjects.length && subjects.length <= semantic.length * 2;
};

type LoggedBranch = {
  upgrades: Record<string, unknown>[];
};

type Log = {
  branches: Map<string, LoggedBranch>;
  titles: Map<string, string>;
  problems: string[];
  /** How the run ended, or null as long as Renovate has not said. */
  finished: { result: string; exitCode: number } | null;
};

const readLine = (line: string, log: Log): void => {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    // npx and npm print lines of their own, which are not part of the log.
    return;
  }
  if (!isRecord(record) || typeof record['msg'] !== 'string') {
    return;
  }
  const message = record['msg'];
  const branch = record['branch'];

  if (message === BRANCH_MESSAGE) {
    if (typeof branch !== 'string' || !Array.isArray(record['config'])) {
      throw new TypeError(`Renovate logged "${BRANCH_MESSAGE}" in a shape this script does not know.`);
    }
    log.branches.set(branch, { upgrades: record['config'].filter((upgrade) => isRecord(upgrade)) });
    return;
  }
  if (message.startsWith(TITLE_MESSAGE_PREFIX) && typeof branch === 'string') {
    const title: unknown = JSON.parse(message.slice(TITLE_MESSAGE_PREFIX.length));
    if (typeof title === 'string') {
      // The last one counts: Renovate works the title out once for each update of the branch.
      log.titles.set(branch, title);
    }
    return;
  }
  if (message === FINISHED_MESSAGE) {
    log.finished = {
      result: typeof record['result'] === 'string' ? record['result'] : 'unknown',
      exitCode: typeof record['exitCode'] === 'number' ? record['exitCode'] : 0,
    };
    return;
  }
  if (typeof record['level'] === 'number' && WARNING_LEVEL <= record['level']) {
    log.problems.push(message);
  }
};

const publishTimes = new Map<string, string>();

/**
 * The environment npx installs and runs a version of Renovate in. Renovate names ranges for
 * its own dependencies, which npx would resolve to whatever is newest at that moment: a
 * package published seconds ago, whose files the registry may not serve yet, and which
 * nobody has run. So npm is told to resolve them as they were a minute after that version
 * of Renovate was published, which also makes two runs of one version install the same.
 *
 * Renovate inherits the setting. It looks versions up over HTTP itself and starts no npm
 * in a run that only looks up, which is the only kind this plugin makes.
 */
export const renovateEnvironment = (version: string): NodeJS.ProcessEnv => {
  let published = publishTimes.get(version);
  if (published === undefined) {
    const result = run('npm', ['view', `renovate@${version}`, 'time', '--json']);
    let times: unknown;
    try {
      times = JSON.parse(result.stdout);
    } catch {
      times = undefined;
    }
    const time = isRecord(times) ? times[version] : undefined;
    if (result.status !== 0 || typeof time !== 'string' || Number.isNaN(Date.parse(time))) {
      throw new Error(`When Renovate ${version} was published could not be looked up with npm:\n${result.stderr.trim() || result.stdout.trim()}`);
    }
    published = time;
    publishTimes.set(version, published);
  }
  return { ...process.env, npm_config_before: new Date(Date.parse(published) + 60_000).toISOString() };
};

/**
 * Runs Renovate in the directory and collects what it logged. The output is read as it
 * comes and only the parts that are needed are kept.
 */
const runRenovate = async (directory: string, reportFile: string, version: string): Promise<Log> => {
  const args = [
    '--yes',
    `renovate@${version}`,
    '--platform=local',
    '--dry-run=lookup',
    '--report-type=file',
    `--report-path=${reportFile}`,
  ];
  if (usesSemanticCommits(directory)) {
    args.push('--semantic-commits=enabled');
  }

  const token = githubToken();
  const child = spawn('npx', args, {
    cwd: directory,
    env: {
      ...renovateEnvironment(version),
      LOG_LEVEL: 'info',
      LOG_FORMAT: 'json',
      RENOVATE_CONFIG_FILE: GLOBAL_CONFIG,
      ...(token === undefined ? {} : { GITHUB_COM_TOKEN: token }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const log: Log = { branches: new Map(), titles: new Map(), problems: [], finished: null };
  // Only the end is kept: it is where npx or Renovate say why they stopped.
  let errorOutput = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    errorOutput = `${errorOutput}${chunk}`.slice(-4000);
  });

  // Never rejects: nothing waits for it while the output is read, and a rejection nobody
  // waits for ends the process on the spot.
  const exited = new Promise<number | Error>((resolve) => {
    child.on('error', resolve);
    child.on('close', (code) => {
      resolve(code ?? 1);
    });
  });

  try {
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      readLine(line, log);
    }
  } catch (error) {
    // Renovate would go on writing to a pipe nobody reads, and never end.
    child.kill();
    throw error;
  }
  const status = await exited;
  if (status instanceof Error) {
    throw new TypeError(`Renovate could not be started with npx: ${status.message}`, { cause: status });
  }
  if (status !== 0) {
    throw new Error(`Renovate ${version} failed with status ${status}:\n${errorOutput.trim()}`);
  }
  // Renovate also exits with 0 when it gave the repository up, on a registry that does not
  // answer for one. Its branches are then missing, which must not be read as "all merged".
  if (log.finished === null || log.finished.exitCode !== 0) {
    throw new Error(
      log.finished === null
        ? `Renovate ${version} ended without saying that it finished the repository.`
        : `Renovate ${version} gave the repository up: ${log.finished.result}.${log.problems.length === 0 ? '' : `\n${log.problems.join('\n')}`}`,
    );
  }
  return log;
};

type ReportDependency = {
  depName?: unknown;
  skipReason?: unknown;
  updates?: unknown;
};

type Report = {
  updates: number;
  skipped: Detection['skipped'];
};

/**
 * Reads from Renovate's report what the log is checked against: how many updates Renovate
 * found, and which dependencies it did not look up.
 */
const readReport = (reportFile: string): Report => {
  const report: Report = { updates: 0, skipped: [] };
  const content: unknown = JSON.parse(readFileSync(reportFile, 'utf8'));
  const repositories = isRecord(content) && isRecord(content['repositories']) ? Object.values(content['repositories']) : [];
  for (const repository of repositories) {
    const managers = isRecord(repository) && isRecord(repository['packageFiles']) ? Object.values(repository['packageFiles']) : [];
    for (const packageFile of managers.flatMap((files): unknown[] => (Array.isArray(files) ? files : []))) {
      if (!isRecord(packageFile) || !Array.isArray(packageFile['deps'])) {
        continue;
      }
      for (const dependency of packageFile['deps'] as ReportDependency[]) {
        report.updates += Array.isArray(dependency.updates) ? dependency.updates.length : 0;
        if (typeof dependency.skipReason === 'string' && typeof dependency.depName === 'string') {
          report.skipped.push({
            packageFile: stringOrNull(packageFile['packageFile']) ?? '',
            depName: dependency.depName,
            reason: dependency.skipReason,
          });
        }
      }
    }
  }
  return report;
};

const toUpdate = (upgrade: Record<string, unknown>): Update | null => {
  const { manager, datasource, packageFile, depName, updateType } = upgrade;
  if (
    typeof manager !== 'string'
    || typeof datasource !== 'string'
    || typeof packageFile !== 'string'
    || typeof depName !== 'string'
    || typeof updateType !== 'string'
  ) {
    return null;
  }
  return {
    manager,
    datasource,
    packageFile,
    depName,
    currentValue: stringOrNull(upgrade['currentValue']),
    currentDigest: stringOrNull(upgrade['currentDigest']),
    newValue: stringOrNull(upgrade['newValue']),
    newVersion: stringOrNull(upgrade['newVersion']),
    newDigest: stringOrNull(upgrade['newDigest']),
    updateType,
    sourceUrl: stringOrNull(upgrade['sourceUrl']),
  };
};

/**
 * The updates without those that say the same twice. Renovate reports a dependency once for
 * each place a file declares it, such as an action that several jobs of a workflow use.
 */
const distinct = (updates: Update[]): Update[] => {
  const seen = new Set<string>();
  return updates.filter((update) => {
    const key = [updateKey(update), update.currentValue ?? '', update.currentDigest ?? ''].join('|');
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
};

const labelsOf = (upgrades: Record<string, unknown>[]): string[] => {
  const labels = new Set<string>();
  for (const upgrade of upgrades) {
    for (const name of ['labels', 'addLabels']) {
      const value = upgrade[name];
      for (const label of Array.isArray(value) ? value : []) {
        if (typeof label === 'string') {
          labels.add(label);
        }
      }
    }
  }
  return [...labels];
};

const toDetection = (log: Log, report: Report, version: string): Detection => {
  const detection: Detection = {
    renovateVersion: version,
    branches: [],
    replacements: [],
    ignored: [],
    skipped: report.skipped,
    problems: [...new Set(log.problems)],
  };

  for (const [branchName, { upgrades }] of log.branches) {
    if (upgrades.some((upgrade) => upgrade['updateType'] === 'lockFileMaintenance')) {
      // It has no list of updates to apply and check, and it comes back with every run.
      detection.ignored.push({ branchName, reason: 'Lock file maintenance is not handled by this plugin.' });
      continue;
    }
    // Renovate keeps an update pending until it meets checks such as `minimumReleaseAge`,
    // and one that waits for approval on the Dependency Dashboard until someone gives it
    // there. There is no dashboard here, so such an update is not opened at all.
    const ready = upgrades.filter((upgrade) => upgrade['pendingChecks'] !== true && upgrade['dependencyDashboardApproval'] !== true);
    const updates = ready.map((upgrade) => toUpdate(upgrade));
    const title = log.titles.get(branchName);
    if (updates.includes(null) || title === undefined) {
      throw new Error(`Renovate logged the branch ${branchName} in a shape this script does not know.`);
    }
    if (ready.length < upgrades.length) {
      detection.ignored.push({
        branchName,
        reason: `${upgrades.length - ready.length} of its updates are held back by Renovate: they have not met its checks yet, or wait for approval.`,
      });
    }
    if (ready.length === 0) {
      continue;
    }
    for (const [index, upgrade] of ready.entries()) {
      const update = updates[index];
      if (update !== null && update !== undefined && isAppliedByScript(update)) {
        detection.replacements.push({ update, upgrade });
      }
    }
    detection.branches.push({
      branchName,
      title,
      groupName: stringOrNull(ready[0]?.['groupName']),
      automerge: ready.every((upgrade) => upgrade['automerge'] === true),
      labels: labelsOf(ready),
      updates: distinct(updates.filter((update) => update !== null)),
    });
  }

  if (0 < report.updates && log.branches.size === 0) {
    throw new Error(
      `Renovate ${version} reports ${report.updates} updates, but its log names no branch for them. `
      + 'The messages this script reads have probably changed in this version of Renovate.',
    );
  }
  return detection;
};

/** The keys of every update of a detection, which is what two detections are compared by. */
export const detectedKeys = (detection: Detection): string[] => {
  return detection.branches.flatMap((branch) => branch.updates.map((update) => updateKey(update)));
};

export const detect = async (directory: string, version: string = renovateVersion()): Promise<Detection> => {
  const temporary = mkdtempSync(path.join(tmpdir(), 'dependency-updater-renovate-'));
  try {
    const reportFile = path.join(temporary, 'report.json');
    const log = await runRenovate(directory, reportFile, version);
    return toDetection(log, readReport(reportFile), version);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
};
