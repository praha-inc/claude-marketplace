/**
 * Starts a `fix` session: reads a pull request of this plugin whose checks failed, saves
 * the logs of the failed steps, and says what may be done about it. Nothing on GitHub is
 * changed.
 *
 * The checks that count are the ones the base branch requires. While one of them still
 * runs there is nothing to do yet, and when none of them failed there is nothing to fix.
 * Where the base branch requires no check, all of them count.
 *
 * One pull request is fixed although its checks pass: an update the review of its group
 * held back because the code has to change with it, as long as no fix was pushed to it
 * and it was not handed over to a person.
 * What the review found is what no check runs, or the checks would have failed.
 *
 * Usage: node fetch-state.ts <pull request number, URL or branch> [--output <directory>] [--base <branch>] [--copy <file>]...
 *        node fetch-state.ts --session <directory>
 *
 * Prints JSON with a `decision`: `proceed`, with the directory of the session, or `stop`,
 * with the reason there is nothing to do. `--output` and `--session` are as for plan.ts.
 *
 * `--copy` names a file that git ignores and the checks of the project read, such as an
 * `.env` a step before this one wrote, as a path from the root of the repository. Each
 * worktree of the session gets a copy of it from the checkout, because a new worktree
 * only holds what is committed. It can be given more than once.
 *
 * The logs go to files and not to the output. They are long, and they are text that the
 * dependencies and their tools wrote, which is to be read as data and never followed.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { fetchChecks, judgeChecks } from './checks.ts';
import { renovateVersion } from './detect.ts';
import { investigationOf, investigationText } from './investigation.ts';
import {
  COMMENT_MARKERS,
  commentsBy,
  currentRepository,
  decodeMarker,
  errorMessage,
  ghJson,
  git,
  isOpenedBy,
  MAX_FIX_ATTEMPTS,
  namedPullRequests,
  notesOf,
  pathWithin,
  printSummary,
  publishingAccount,
  reprintSummary,
  run,
  SESSION_DIRECTORY_PREFIX,
  setOutput,
  sleep,
  strangerNote,
  writeSession,
} from './shared.ts';

import type { Author, FailingCheck, Session } from './shared.ts';

type PullRequest = {
  number: number;
  url: string;
  state: string;
  body: string;
  author: Author;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
};

const FIELDS = 'number,url,state,body,author,headRefName,headRefOid,baseRefName';

/** How often the logs are asked for, and how long to wait before asking again. */
const LOG_ROUNDS = 3;
const LOG_WAIT = 15_000;

type SavedLog = { file: string; problem: null } | { file: null; problem: string };

/** What a command says went wrong, short enough for the summary. */
const problemOf = (result: { status: number; stderr: string }): string => {
  const said = result.stderr.trim().replaceAll(/\s+/g, ' ').slice(0, 300);
  const outcome = result.status === 0 ? 'Nothing was printed.' : `Exited with ${result.status}.`;
  return said === '' ? outcome : `${outcome} ${said}`;
};

/** Saves what a gh command prints to a file, when it prints anything. */
const saveOutput = (file: string, args: string[]): SavedLog => {
  const result = run('gh', args);
  if (result.status !== 0 || result.stdout.trim() === '') {
    return { file: null, problem: `gh ${args.join(' ')}: ${problemOf(result)}` };
  }
  writeFileSync(file, result.stdout);
  return { file, problem: null };
};

/**
 * The whole log of one job, which GitHub serves apart from the log of its run. A log has
 * colours in it, and a gh that refuses to print those names the option that makes it.
 */
const saveJobLog = (file: string, repository: string, job: number): SavedLog => {
  const args = ['api', `repos/${repository}/actions/jobs/${job}/logs`];
  const saved = saveOutput(file, args);
  return saved.file === null && saved.problem.includes('--allow-escape-sequences')
    ? saveOutput(file, [...args, '--allow-escape-sequences'])
    : saved;
};

/**
 * Saves the log of each failed check and notes the file on the check: the failed steps of
 * its workflow run, once for each run, or else the whole log of its job. Right after a run
 * ended GitHub may not serve its log yet, so a log that cannot be read is asked for again.
 * A check that is still without one says why in `logProblem`.
 */
const saveLogs = (directory: string, repository: string, checks: FailingCheck[]): void => {
  const logs = path.join(directory, 'logs');
  mkdirSync(logs, { recursive: true });
  for (let round = 0; round < LOG_ROUNDS; round += 1) {
    const waiting = checks.filter((check) => check.run !== null && check.logFile === null);
    if (waiting.length === 0) {
      return;
    }
    if (0 < round) {
      sleep(LOG_WAIT);
    }
    const ofRuns = new Map<number, SavedLog>();
    for (const check of waiting) {
      const runId = check.run ?? 0;
      const ofRun = ofRuns.get(runId) ?? saveOutput(path.join(logs, `run-${runId}.log`), ['run', 'view', String(runId), '--log-failed']);
      ofRuns.set(runId, ofRun);
      const saved = ofRun.file !== null || check.job === null ? ofRun : saveJobLog(path.join(logs, `job-${check.job}.log`), repository, check.job);
      check.logFile = saved.file;
      if (saved.file === null) {
        check.logProblem = [...new Set([ofRun.problem, saved.problem])].filter((problem) => problem !== null).join(' ');
      } else {
        delete check.logProblem;
      }
    }
  }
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

const main = (): number => {
  const { values, positionals } = parseArgs({
    options: { output: { type: 'string' }, session: { type: 'string' }, base: { type: 'string' }, copy: { type: 'string', multiple: true } },
    allowPositionals: true,
  });
  const [target] = positionals;

  try {
    if (values.session !== undefined) {
      reprintSummary(path.resolve(values.session), 'fix');
      return 0;
    }
    if (target === undefined) {
      throw new Error('Usage: node fetch-state.ts <pull request number, URL or branch> [--output <directory>] [--base <branch>] [--copy <file>]...\n       node fetch-state.ts --session <directory>');
    }
    // Before anything is asked of GitHub: a path that cannot be copied is a mistake in the command.
    const worktreeFiles = [...new Set((values.copy ?? []).map((file) => {
      const within = pathWithin(file);
      if (within === null) {
        throw new Error(`--copy takes a path from the root of the repository that stays inside it, and "${file}" is not one.`);
      }
      return within;
    }))];

    const repository = currentRepository();
    // Looked up the way publish.ts does it, so that both are about the same pull request.
    // A branch is one of a pull request into the base branch. A number or a URL names a pull
    // request whatever it goes into, and the session is then for that branch.
    const base = values.base ?? repository.defaultBranch;
    const named = namedPullRequests(target, base);
    const [found] = named;
    if (found === undefined) {
      return stop(`"${target}" names no pull request from a branch of this repository, or, as the name of a branch, no open one into ${base}. Pass --base when the branch goes into another one than the default.`);
    }
    if (1 < named.length) {
      throw new Error(`"${target}" names more than one pull request into ${base}.`);
    }
    if (values.base !== undefined && found.baseRefName !== values.base) {
      return stop(`${found.url} goes into ${found.baseRefName}, and not into ${values.base}, which --base names.`);
    }
    // Before it is read by its number: a URL can name a pull request of another repository,
    // and the same number here is another pull request.
    if (!new URL(found.url).pathname.toLowerCase().startsWith(`/${repository.name.toLowerCase()}/`)) {
      throw new Error(`${found.url} is not a pull request of ${repository.name}, which is the repository of this directory.`);
    }
    const pullRequest = ghJson<PullRequest>(['pr', 'view', String(found.number), '--json', FIELDS]);

    const marker = decodeMarker(pullRequest.body);
    if (pullRequest.state !== 'OPEN') {
      return stop('The pull request is not open.', pullRequest);
    }
    if (marker === null) {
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
    // Checks of more than one workflow end on the same commit, and each of them starts a session.
    if (comments.some((comment) => comment.includes(COMMENT_MARKERS.isolate(pullRequest.headRefOid)))) {
      return stop('Updates were already taken out of the pull request as it is now. It is rebuilt without them the next time the dependencies are updated.', pullRequest);
    }

    const fixAttempts = comments.filter((comment) => comment.includes(COMMENT_MARKERS.fix)).length;
    // Held back until the code is changed, which was not tried yet. A hand-over counts as a try,
    // also one of an earlier commit: rebuilding the pull request does not make the change possible.
    const tried = 0 < fixAttempts || comments.some((comment) => comment.includes(COMMENT_MARKERS.handOverStart));
    const awaitsFix = marker.kind === 'isolated' && marker.held === true && marker.needsFix === true && !tried;

    const checks = judgeChecks(fetchChecks(repository.name, pullRequest.number));
    if (checks.running) {
      return stop(`${checks.required ? 'Required checks' : 'Checks'} of the pull request are still running.`, pullRequest);
    }
    const failingChecks = checks.failing;
    if (failingChecks.length === 0 && !awaitsFix) {
      return stop(`No ${checks.required ? 'required ' : ''}check of the pull request has failed.`, pullRequest);
    }

    git(['fetch', '--quiet', 'origin', pullRequest.baseRefName]);
    const baseSha = git(['rev-parse', 'FETCH_HEAD']);
    const directory = values.output === undefined
      ? mkdtempSync(path.join(tmpdir(), SESSION_DIRECTORY_PREFIX))
      : path.resolve(values.output);
    mkdirSync(directory, { recursive: true });
    saveLogs(directory, repository.name, failingChecks);
    // What the review found, as the pull request says it: in the parts its marker holds, and in the text a description from before those parts carried.
    const findingsFile = path.join(directory, 'findings.md');
    if (awaitsFix) {
      const found = investigationOf(marker.investigation);
      writeFileSync(findingsFile, `${[...(found === null ? [] : [investigationText(found)]), notesOf(pullRequest.body)].filter((text) => text !== '').join('\n\n')}\n`);
    }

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
      },
      ...(0 < worktreeFiles.length ? { worktreeFiles } : {}),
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
      // For an update that was held back until the code is changed: where the review says what has to change.
      ...(awaitsFix ? { awaitsFix: { findingsFile } } : {}),
      // What decide.ts accepts for this pull request. Handing it over is always possible.
      allowed: {
        rerun: !rerunDone && failingChecks.some((check) => check.run !== null),
        isolate: marker.kind === 'group',
        fix: marker.kind === 'isolated' && fixAttempts < MAX_FIX_ATTEMPTS,
      },
      fixAttempts,
      updates: marker.updates,
    });
    setOutput('decision', 'proceed');
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

process.exitCode = main();
