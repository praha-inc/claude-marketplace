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
 * Renovate is also told to leave alone the files Claude Code does not let Claude edit, and
 * the files that are symbolic links: an update nobody can apply is better not found.
 *
 * Those messages are not an interface Renovate promises to keep, and the latest version of
 * Renovate is run unless one is named. So a run whose report lists updates while the log
 * names no branch is treated as a failure rather than as "nothing to update", and a session
 * keeps to the version it began with.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { isRecord, run, semanticPrefix, updateKey } from './shared.ts';

import type { Update } from './shared.ts';

/** A version as it is published, and not a tag or a range that stands for one. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export const isExactVersion = (value: unknown): value is string => {
  return typeof value === 'string' && EXACT_VERSION.test(value);
};

/**
 * What npm says of a version of Renovate, or of the versions a tag or a range stands for:
 * the value of one field, which is undefined when npm did not answer, and what it printed.
 */
const viewRenovate = (version: string, field: string): { value: unknown; output: string } => {
  const result = run('npm', ['view', `renovate@${version}`, field, '--json']);
  let value: unknown;
  try {
    value = result.status === 0 ? JSON.parse(result.stdout) : undefined;
  } catch {
    value = undefined;
  }
  return { value, output: result.stderr.trim() || result.stdout.trim() };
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
  const { value, output } = viewRenovate(wanted, 'version');
  // A range matches several versions, which npm lists from the oldest to the newest.
  const version: unknown = Array.isArray(value) ? value.at(-1) : value;
  if (!isExactVersion(version)) {
    throw new Error(`The version of Renovate that "${wanted}" stands for could not be looked up with npm:\n${output}`);
  }
  resolvedVersion = version;
  return resolvedVersion;
};

const GLOBAL_CONFIG = path.join(import.meta.dirname, 'renovate-global.json');

/**
 * The paths Claude Code does not let Claude write to where nobody is there to approve it,
 * which no allowed tool changes: its "protected paths", as its documentation lists them
 * (https://code.claude.com/docs/en/permission-modes#protected-paths). A directory protects
 * what is in it, and a file is protected by its name, in whatever directory it is.
 *
 * An update in such a file cannot be applied by this plugin, and one that cannot be applied
 * takes its whole group with it. So Renovate is told not to look these files up at all.
 */
const PROTECTED_DIRECTORIES = ['.git', '.config/git', '.vscode', '.idea', '.husky', '.cargo', '.devcontainer', '.yarn', '.mvn', '.claude'];
const PROTECTED_FILES = [
  '.gitconfig', '.gitmodules',
  '.bashrc', '.bash_profile', '.bash_login', '.bash_aliases', '.bash_logout', '.zshrc', '.zprofile', '.zshenv', '.zlogin', '.zlogout', '.profile', '.envrc',
  '.npmrc', '.yarnrc', '.yarnrc.yml', '.pnp.cjs', '.pnp.loader.mjs', '.pnpmfile.cjs', 'bunfig.toml', '.bunfig.toml',
  '.bazelrc', '.bazelversion', '.bazeliskrc',
  '.pre-commit-config.yaml', 'lefthook.yml', 'lefthook.yaml', '.lefthook.yml', '.lefthook.yaml',
  'gradle-wrapper.properties', 'maven-wrapper.properties',
  '.devcontainer.json',
  '.ripgreprc', 'pyrightconfig.json',
  '.mcp.json', '.claude.json',
];

/** What Renovate gives as the reason for a dependency a rule disabled. */
const DISABLED_REASONS = new Set(['disabled', 'package-rules']);

const PROTECTED_REASON = 'Claude Code does not let Claude edit this file, so this plugin leaves its updates to Renovate itself or to a person.';

/** Whether a file of the repository is one Claude Code does not let Claude edit. */
const isProtectedFile = (file: string): boolean => {
  const segments = file.split('/');
  const directory = `/${segments.slice(0, -1).join('/')}/`;
  return PROTECTED_FILES.includes(segments.at(-1) ?? '') || PROTECTED_DIRECTORIES.some((name) => directory.includes(`/${name}/`));
};

/** The mode git records for a symbolic link. */
const LINK_MODE = '120000';

const LINK_REASON = 'The file is a symbolic link. Renovate does not read one on GitHub, and Claude Code does not let Claude write through one, so this plugin leaves its updates alone.';

/**
 * The files of the directory that are symbolic links, as git has them.
 *
 * On a hosting platform Renovate lists the regular files of a repository and nothing else.
 * On the `local` platform it lists whatever git does, links among them, and reads what they
 * point to. An update it finds that way cannot be applied: Claude Code refuses to write
 * through a link, and what the link points to may not belong to the repository at all, as
 * with a file of a submodule. So Renovate is told to leave these files alone here as well.
 */
const linkedFiles = (directory: string): string[] => {
  const result = run('git', ['ls-files', '--stage', '-z'], { cwd: directory });
  if (result.status !== 0) {
    return [];
  }
  return result.stdout
    .split('\0')
    .filter((entry) => entry.startsWith(`${LINK_MODE} `) && entry.includes('\t'))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1));
};

/** Whether a file of the repository is a symbolic link, or is reached through one. */
const isLinkedFile = (file: string, links: string[]): boolean => {
  return links.some((link) => file === link || file.startsWith(`${link}/`));
};

/** A path as a pattern of `matchFileNames` that matches that path and no other. */
const literalPattern = (file: string): string => {
  return file.replaceAll(/[!()*+?@[\\\]{|}]/g, String.raw`\$&`);
};

/**
 * Writes the settings Renovate is run with: the ones of renovate-global.json, and the rules
 * that keep the protected files and the symbolic links out. The rules are forced, so that
 * they hold whatever the configuration of the repository says about those files.
 */
const writeGlobalConfig = (file: string, links: string[]): void => {
  const settings: unknown = JSON.parse(readFileSync(GLOBAL_CONFIG, 'utf8'));
  if (!isRecord(settings)) {
    throw new Error(`${GLOBAL_CONFIG} does not hold the settings of Renovate.`);
  }
  const added = [
    {
      description: 'Files Claude Code does not let Claude edit.',
      matchFileNames: [...PROTECTED_DIRECTORIES.map((name) => `**/${name}/**`), ...PROTECTED_FILES.map((name) => `**/${name}`)],
      force: { enabled: false },
    },
    {
      description: 'Files that are symbolic links.',
      matchFileNames: links.flatMap((link) => [literalPattern(link), `${literalPattern(link)}/**`]),
      force: { enabled: false },
    },
  ].filter((rule) => 0 < rule.matchFileNames.length);
  const rules: unknown[] = Array.isArray(settings['packageRules']) ? settings['packageRules'] : [];
  writeFileSync(file, `${JSON.stringify({ ...settings, packageRules: [...rules, ...added] }, null, 2)}\n`);
};

const BRANCH_MESSAGE = 'generateBranchConfig';
const TITLE_MESSAGE_PREFIX = 'prTitle: ';
/** The message Renovate ends its work on a repository with, at info level, with how it went. */
const FINISHED_MESSAGE = 'Repository finished';
/** The level from which Renovate's log lines are warnings. */
const WARNING_LEVEL = 40;

export type DetectedBranch = {
  branchName: string;
  title: string;
  /** Whether every update on the branch may merge on its own. One that may not holds back the rest. */
  automerge: boolean;
  labels: string[];
  updates: Update[];
};

export type Detection = {
  renovateVersion: string;
  branches: DetectedBranch[];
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
  const semantic = subjects.filter((subject) => semanticPrefix(subject) !== '');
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

const publishTimes = new Map<string, number>();

const isTime = (value: unknown): value is string => {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
};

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
const renovateEnvironment = (version: string): NodeJS.ProcessEnv => {
  let published = publishTimes.get(version);
  if (published === undefined) {
    const { value, output } = viewRenovate(version, 'time');
    const time = isRecord(value) ? value[version] : undefined;
    if (!isTime(time)) {
      throw new Error(`When Renovate ${version} was published could not be looked up with npm:\n${output}`);
    }
    published = Date.parse(time);
    publishTimes.set(version, published);
  }
  return { ...process.env, npm_config_before: new Date(published + 60_000).toISOString() };
};

/**
 * Runs Renovate in the directory and collects what it logged. The output is read as it
 * comes and only the parts that are needed are kept.
 */
const runRenovate = async (directory: string, reportFile: string, configFile: string, version: string): Promise<Log> => {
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
      RENOVATE_CONFIG_FILE: configFile,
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
const readReport = (reportFile: string, links: string[]): Report => {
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
          const file = stringOrNull(packageFile['packageFile']) ?? '';
          // Of what the rules above disabled, Renovate only says that it is disabled, which reads as if the repository had.
          const disabled = DISABLED_REASONS.has(dependency.skipReason);
          let reason = dependency.skipReason;
          if (disabled && isProtectedFile(file)) {
            reason = PROTECTED_REASON;
          } else if (disabled && isLinkedFile(file, links)) {
            reason = LINK_REASON;
          }
          report.skipped.push({ packageFile: file, depName: dependency.depName, reason });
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
    detection.branches.push({
      branchName,
      title,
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
    const configFile = path.join(temporary, 'renovate-global.json');
    const links = linkedFiles(directory);
    writeGlobalConfig(configFile, links);
    const log = await runRenovate(directory, reportFile, configFile, version);
    return toDetection(log, readReport(reportFile, links), version);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
};
