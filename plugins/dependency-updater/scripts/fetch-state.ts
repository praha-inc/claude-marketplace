/**
 * Starts a `fix` session: reads a pull request of this plugin whose checks failed, saves
 * the logs of the failed steps, and says what may be done about it. Nothing on GitHub is
 * changed.
 *
 * Usage: node fetch-state.ts <pull request number, URL or branch> [--output <directory>]
 *        node fetch-state.ts --session <directory>
 *
 * Prints JSON with a `decision`: `proceed`, with the directory of the session, or `stop`,
 * with the reason there is nothing to do. `--output` and `--session` are as for plan.ts.
 *
 * For a group that updates files under `.github/`, what isolating each of its dependencies
 * changes in those files is worked out here, before anything is decided, with Renovate's
 * own code (see replace.ts). decide.ts hands the patch to the action that isolates one.
 *
 * The logs go to files and not to the output. They are long, and they are text that the
 * dependencies and their tools wrote, which is to be read as data and never followed.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { detect, renovateVersion } from './detect.ts';
import { replacementPatch } from './replace.ts';
import {
  COMMENT_MARKERS,
  commentsBy,
  currentRepository,
  decodeMarker,
  dependencyKey,
  errorMessage,
  ghJson,
  git,
  isAppliedByScript,
  isOpenedBy,
  MAX_FIX_ATTEMPTS,
  printSummary,
  publishingAccount,
  reprintSummary,
  run,
  SESSION_DIRECTORY_PREFIX,
  setOutput,
  strangerNote,
  writeSession,
} from './shared.ts';

import type { Author, FailingCheck, Marker, Session, SessionPullRequest, Update } from './shared.ts';

type Check = {
  __typename: string;
  name?: string;
  workflowName?: string;
  status?: string;
  conclusion?: string;
  detailsUrl?: string;
  context?: string;
  state?: string;
  targetUrl?: string;
};

type PullRequest = {
  number: number;
  url: string;
  state: string;
  body: string;
  author: Author;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isCrossRepository: boolean;
  statusCheckRollup: Check[] | null;
};

const FIELDS = 'number,url,state,body,author,headRefName,headRefOid,baseRefName,isCrossRepository,statusCheckRollup';
const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE']);
const FAILED_STATES = new Set(['FAILURE', 'ERROR']);
const WORKFLOW_RUN = /\/actions\/runs\/(\d+)/;

const isPending = (check: Check): boolean => {
  return check.__typename === 'CheckRun'
    ? check.status !== 'COMPLETED'
    : check.state === 'PENDING' || check.state === 'EXPECTED';
};

const toFailingCheck = (check: Check): FailingCheck | null => {
  if (check.__typename === 'CheckRun') {
    if (!FAILED_CONCLUSIONS.has(check.conclusion ?? '')) {
      return null;
    }
    const run = WORKFLOW_RUN.exec(check.detailsUrl ?? '')?.[1];
    return {
      name: [check.workflowName, check.name].filter((part) => part !== undefined && part !== '').join(' / '),
      conclusion: check.conclusion ?? '',
      url: check.detailsUrl ?? null,
      run: run === undefined ? null : Number(run),
      logFile: null,
    };
  }
  if (!FAILED_STATES.has(check.state ?? '')) {
    return null;
  }
  return { name: check.context ?? '', conclusion: check.state ?? '', url: check.targetUrl ?? null, run: null, logFile: null };
};

/**
 * Saves the log of the failed steps of each workflow run, once for each run, and notes the
 * file on the checks of that run. A log that cannot be read leaves the check without one.
 */
const saveLogs = (directory: string, checks: FailingCheck[]): void => {
  const logs = path.join(directory, 'logs');
  mkdirSync(logs, { recursive: true });
  const saved = new Map<number, string | null>();
  for (const check of checks) {
    if (check.run === null) {
      continue;
    }
    if (!saved.has(check.run)) {
      const result = run('gh', ['run', 'view', String(check.run), '--log-failed']);
      const file = path.join(logs, `run-${check.run}.log`);
      if (result.status === 0 && result.stdout.trim() !== '') {
        writeFileSync(file, result.stdout);
        saved.set(check.run, file);
      } else {
        saved.set(check.run, null);
      }
    }
    check.logFile = saved.get(check.run) ?? null;
  }
};

/**
 * Works out, for each dependency of a group, what its updates change in the files under
 * `.github/` of the base branch, and saves each as a patch. A failure here does not end the
 * session: the pull request can still be looked into, and the dependency is then isolated
 * without its change to those files, which `verify` reports.
 */
const applyByDependency = async (
  directory: string,
  baseSha: string,
  marker: Marker,
): Promise<{ patches: SessionPullRequest['appliedPatches']; problems: string[] }> => {
  const byDependency = new Map<string, Update[]>();
  for (const update of marker.updates) {
    byDependency.set(dependencyKey(update), [...(byDependency.get(dependencyKey(update)) ?? []), update]);
  }
  const concerned = [...byDependency].filter(([, updates]) => updates.some((update) => isAppliedByScript(update)));
  const patches: SessionPullRequest['appliedPatches'] = [];
  const problems: string[] = [];
  if (marker.kind !== 'group' || concerned.length === 0) {
    return { patches, problems };
  }

  const worktree = path.join(directory, 'worktrees', 'base');
  try {
    git(['worktree', 'add', '--detach', worktree, baseSha]);
    const detection = await detect(worktree);
    for (const [index, [dependency, updates]] of concerned.entries()) {
      const { patch, failed } = replacementPatch(worktree, detection.renovateVersion, detection.replacements, updates);
      if (patch !== null) {
        const file = `isolate-${index + 1}.applied.patch`;
        writeFileSync(path.join(directory, file), patch);
        patches.push({ dependency, file });
      }
      problems.push(...failed);
    }
  } catch (error) {
    problems.push(`What isolating a dependency changes in the files under .github/ could not be worked out: ${errorMessage(error)}`);
  } finally {
    // Not checked: the worktree is not there when it could not be created.
    run('git', ['worktree', 'remove', '--force', worktree]);
  }
  return { patches, problems };
};

/**
 * The version of Renovate for the session to keep to, or an empty text when npm does not
 * say: reading the state of a pull request does not depend on it, and work.ts looks the
 * version up itself when the session names none.
 */
const knownRenovateVersion = (): string => {
  try {
    return renovateVersion();
  } catch {
    return '';
  }
};

const stop = (reason: string, pullRequest?: PullRequest): number => {
  printSummary(null, {
    sessionDirectory: null,
    decision: 'stop',
    reason,
    ...(pullRequest === undefined ? {} : { pullRequest: { number: pullRequest.number, url: pullRequest.url } }),
  });
  setOutput('decision', 'stop');
  return 0;
};

const main = async (): Promise<number> => {
  const { values, positionals } = parseArgs({
    options: { output: { type: 'string' }, session: { type: 'string' } },
    allowPositionals: true,
  });
  const [target] = positionals;
  if (target === undefined && values.session === undefined) {
    process.stderr.write('Usage: node fetch-state.ts <pull request number, URL or branch> [--output <directory>]\n       node fetch-state.ts --session <directory>\n');
    return 1;
  }

  try {
    if (values.session !== undefined || target === undefined) {
      reprintSummary(path.resolve(values.session ?? ''), 'fix');
      return 0;
    }

    const repository = currentRepository();
    const pullRequest = ghJson<PullRequest>(['pr', 'view', target, '--json', FIELDS]);
    if (!new URL(pullRequest.url).pathname.toLowerCase().startsWith(`/${repository.name.toLowerCase()}/`)) {
      process.stderr.write(`${pullRequest.url} is not a pull request of ${repository.name}, which is the repository of this directory.\n`);
      return 1;
    }

    const marker = decodeMarker(pullRequest.body);
    if (pullRequest.state !== 'OPEN') {
      return stop('The pull request is not open.', pullRequest);
    }
    if (marker === null || pullRequest.isCrossRepository) {
      return stop('The pull request was not created by this plugin.', pullRequest);
    }
    // The marker alone does not say so: it is text that others can write into a description.
    const account = publishingAccount();
    if (!isOpenedBy(pullRequest, account)) {
      return stop(`The pull request ${strangerNote(pullRequest.author, account)}`, pullRequest);
    }
    if (marker.head !== pullRequest.headRefOid) {
      return stop('Someone else pushed to the pull request, so it is theirs to finish.', pullRequest);
    }
    // Only what the publishing account wrote: anyone who may comment can write a marker.
    const comments = commentsBy(pullRequest.number, account);
    if (comments.some((comment) => comment.includes(COMMENT_MARKERS.handOver(pullRequest.headRefOid)))) {
      return stop('The pull request was already handed over to a person.', pullRequest);
    }

    const checks = pullRequest.statusCheckRollup ?? [];
    if (checks.some((check) => isPending(check))) {
      return stop('Checks of the pull request are still running.', pullRequest);
    }
    const failingChecks = checks.map((check) => toFailingCheck(check)).filter((check) => check !== null);
    if (failingChecks.length === 0) {
      return stop('No check of the pull request has failed.', pullRequest);
    }

    git(['fetch', '--quiet', 'origin', pullRequest.baseRefName]);
    const baseSha = git(['rev-parse', 'FETCH_HEAD']);
    const directory = values.output === undefined
      ? mkdtempSync(path.join(tmpdir(), SESSION_DIRECTORY_PREFIX))
      : path.resolve(values.output);
    mkdirSync(directory, { recursive: true });
    saveLogs(directory, failingChecks);
    const applied = await applyByDependency(directory, baseSha, marker);

    const fixAttempts = comments.filter((comment) => comment.includes(COMMENT_MARKERS.fix)).length;
    const rerunDone = comments.some((comment) => comment.includes(COMMENT_MARKERS.rerun(pullRequest.headRefOid)));
    const session: Session = {
      tool: 'dependency-updater',
      version: 1,
      kind: 'fix',
      publish: values.output === undefined ? 'skill' : 'caller',
      repository: repository.name,
      author: account,
      baseRef: pullRequest.baseRefName,
      baseSha,
      renovateVersion: knownRenovateVersion(),
      baseline: [],
      pullRequest: {
        number: pullRequest.number,
        url: pullRequest.url,
        head: pullRequest.headRefOid,
        marker,
        failingChecks,
        fixAttempts,
        rerunDone,
        appliedPatches: applied.patches,
      },
      actions: [],
    };
    writeSession(directory, session);

    // `sessionDirectory` comes first, so that it is still there when a long output is cut off: stop-hook.ts reads it from the transcript.
    printSummary(directory, {
      sessionDirectory: directory,
      decision: 'proceed',
      publish: session.publish,
      pullRequest: {
        number: pullRequest.number,
        url: pullRequest.url,
        kind: marker.kind,
        // Whether the Renovate configuration lets the group merge on its own, and so a dependency taken out of it.
        automerge: marker.kind === 'group' && marker.automerge,
        branch: marker.branch,
        title: marker.title,
        head: pullRequest.headRefOid,
        baseRef: pullRequest.baseRefName,
        baseSha,
      },
      failingChecks,
      // What decide.ts accepts for this pull request. Handing it over is always possible.
      allowed: {
        rerun: !rerunDone && failingChecks.some((check) => check.run !== null),
        isolate: marker.kind === 'group',
        fix: marker.kind === 'isolated' && fixAttempts < MAX_FIX_ATTEMPTS,
      },
      fixAttempts,
      updates: marker.updates,
      problems: applied.problems,
    });
    setOutput('decision', 'proceed');
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

process.exitCode = await main();
