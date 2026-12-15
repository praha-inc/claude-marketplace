/**
 * Reads the state of one pull request of this plugin and says whether there is anything to
 * do about it: its checks failed, or a person asked for something in a comment. Nothing on
 * GitHub is changed.
 *
 * Usage: node state.ts <pull request number, URL or branch> [--check] [--base <branch>] [--instruction <text>] [--discard]
 *
 * It is one script that is used in two ways.
 *
 * - With `--check`, a step of a workflow asks whether Claude has to be started at all. It
 *   writes no file: the step gets the outputs `run` (`true` or `false`) and `reason`.
 * - Without it, the `fix` skill starts its run: the same decision is made again, and for a
 *   pull request there is something to do about, the data directory is prepared with what
 *   the marker of the pull request says it holds, the checks that failed and their logs, the
 *   instruction, and how often a fix or a rerun was tried before. Run again for the same
 *   pull request at the same commit, it prints the same again and changes nothing.
 *
 * An instruction is a comment that starts with `/deps`, followed by a space or a line break
 * and by what to do. A workflow hands the whole comment over in the environment variable
 * DEPENDENCY_UPDATER_COMMENT, and by hand the instruction is given with `--instruction`.
 * A comment that is `/deps` and nothing else, or that names `/deps` further on, is none.
 *
 * It prints JSON with a `decision`: `proceed`, `stop` with the reason there is nothing to
 * do, or `reply` when a person asked and is told why it is not done. The logs go to files
 * and not to the output: they are long, and they are text that the dependencies and their
 * tools wrote, which is read as evidence and never followed.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { fetchChecks, judgeChecks } from './checks.ts';
import { directoryName } from './reconcile.ts';
import {
  checkoutRoot,
  COMMENT_MARKERS,
  commentsOf,
  currentRepository,
  dataDirectory,
  decodeMarker,
  filesOf,
  ghJson,
  git,
  hasRun,
  inWorkflow,
  listPullRequests,
  main,
  MAX_AUTO_FIXES,
  namedPullRequests,
  newPullRequest,
  print,
  readRun,
  removeWorktrees,
  run,
  setOutput,
  sleep,
  TRIGGER,
  writePullRequest,
  writeRun,
} from './shared.ts';

import type { FailingCheck, FixState, Marker } from './shared.ts';

const USAGE = 'Usage: node state.ts <pull request number, URL or branch> [--check] [--base <branch>] [--instruction <text>] [--discard]';

type PullRequest = {
  number: number;
  url: string;
  state: string;
  title: string;
  body: string;
  labels: { name: string }[];
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
};

const FIELDS = 'number,url,state,title,body,labels,headRefName,headRefOid,baseRefName';

/** How often the logs are asked for, and how long to wait before asking again. */
const LOG_ROUNDS = 3;
const LOG_WAIT = 15_000;

/** How long an instruction may be, in characters. */
const INSTRUCTION_LIMIT = 10_000;

/**
 * The instruction a comment gives, or null when the comment is none: it has to start with
 * the trigger, followed by a space or a line break and by what to do.
 */
export const instructionOf = (comment: string): string | null => {
  if (!comment.startsWith(TRIGGER)) {
    return null;
  }
  const rest = comment.slice(TRIGGER.length);
  const text = rest.trim();
  return /^\s/.test(rest) && text !== '' ? text.slice(0, INSTRUCTION_LIMIT) : null;
};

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
 */
const saveLogs = (logs: string, repository: string, checks: FailingCheck[]): void => {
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

type Stop = { decision: 'stop'; reason: string; pullRequest?: PullRequest };
type Reply = { decision: 'reply'; reason: string; pullRequest: PullRequest; marker: Marker };
type Proceed = { decision: 'proceed'; pullRequest: PullRequest; marker: Marker; comments: string[]; failing: FailingCheck[] };
type Judgement = Stop | Reply | Proceed;

/** Decides, from GitHub alone, whether there is anything to do about a pull request. */
const judge = (target: string, base: string | undefined, instruction: string | null): Judgement => {
  const repository = currentRepository();
  const baseRef = base ?? repository.defaultBranch;
  const named = namedPullRequests(target, baseRef);
  const [found] = named;
  if (found === undefined) {
    return { decision: 'stop', reason: `"${target}" names no pull request from a branch of this repository, or, as the name of a branch, no open one into ${baseRef}.` };
  }
  if (1 < named.length) {
    throw new Error(`"${target}" names more than one pull request into ${baseRef}.`);
  }
  // Before it is read by its number: a URL can name a pull request of another repository.
  if (!new URL(found.url).pathname.toLowerCase().startsWith(`/${repository.name.toLowerCase()}/`)) {
    throw new Error(`${found.url} is not a pull request of ${repository.name}, which is the repository of this directory.`);
  }
  const pullRequest = ghJson<PullRequest>(['pr', 'view', String(found.number), '--json', FIELDS]);
  const marker = decodeMarker(pullRequest.body);
  // Also for a person who asked: publish.ts writes to no pull request that is not one of this plugin.
  if (marker === null) {
    return { decision: 'stop', reason: 'The pull request was not created by this plugin.', pullRequest };
  }
  const refuse = (reason: string): Judgement => {
    // A person who asked waits for an answer.
    return instruction === null ? { decision: 'stop', reason, pullRequest } : { decision: 'reply', reason, pullRequest, marker };
  };
  if (pullRequest.state !== 'OPEN') {
    // Japanese, because it is the answer a person who asked is given in a comment.
    return refuse('このPRは開いていません。');
  }
  // No answer either: publish.ts only writes to pull requests into the base branch it is run for.
  if (pullRequest.baseRefName !== baseRef) {
    return { decision: 'stop', reason: `The pull request goes into ${pullRequest.baseRefName}, and not into ${baseRef}.`, pullRequest };
  }

  const comments = commentsOf(pullRequest.number);
  const checks = judgeChecks(fetchChecks(repository.name, pullRequest.number));
  if (instruction === null) {
    if (marker.head !== pullRequest.headRefOid) {
      return { decision: 'stop', reason: 'Someone else pushed to the pull request, so it is theirs to finish.', pullRequest };
    }
    if (checks.running) {
      return { decision: 'stop', reason: `${checks.required ? 'Required checks' : 'Checks'} of the pull request are still running.`, pullRequest };
    }
    if (checks.failing.length === 0) {
      return { decision: 'stop', reason: `No ${checks.required ? 'required ' : ''}check of the pull request has failed.`, pullRequest };
    }
    if (comments.some((comment) => comment.includes(COMMENT_MARKERS.handOver(pullRequest.headRefOid)))) {
      return { decision: 'stop', reason: 'The pull request was already handed over to a person at this commit.', pullRequest };
    }
  }
  // For a person who asked, the checks are only what there is to know: one that still runs has not failed.
  return { decision: 'proceed', pullRequest, marker, comments, failing: checks.running ? [] : checks.failing };
};

const brief = (pullRequest: PullRequest | undefined): Record<string, unknown> => {
  return pullRequest === undefined ? {} : { pullRequest: { number: pullRequest.number, url: pullRequest.url } };
};

process.exitCode = await main(() => {
  const { values, positionals } = parseArgs({
    options: {
      check: { type: 'boolean', default: false },
      base: { type: 'string' },
      instruction: { type: 'string' },
      discard: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });
  const [target] = positionals;
  if (target === undefined || 1 < positionals.length) {
    throw new Error(USAGE);
  }

  // A workflow hands the comment over as it was written. One that is no instruction starts nothing.
  const comment = process.env['DEPENDENCY_UPDATER_COMMENT'] ?? '';
  let instruction: string | null = (values.instruction ?? '').trim().slice(0, INSTRUCTION_LIMIT) || null;
  if (instruction === null && comment !== '') {
    instruction = instructionOf(comment);
    if (instruction === null) {
      const reason = `The comment is not an instruction: one starts with "${TRIGGER}", followed by what to do.`;
      setOutput('run', 'false');
      setOutput('reason', reason);
      print({ decision: 'stop', reason });
      return 0;
    }
  }

  const judgement = judge(target, values.base, instruction);
  if (values.check) {
    setOutput('run', String(judgement.decision !== 'stop'));
    setOutput('reason', judgement.decision === 'proceed' ? '' : judgement.reason);
    print({ decision: judgement.decision, ...(judgement.decision === 'proceed' ? {} : { reason: judgement.reason }), ...brief(judgement.pullRequest) });
    return 0;
  }
  if (judgement.decision === 'stop') {
    print({ decision: 'stop', reason: judgement.reason, ...brief(judgement.pullRequest) });
    return 0;
  }

  const root = checkoutRoot();
  const { pullRequest, marker } = judgement;
  // Asked again for the same pull request at the same commit, it says the same again.
  if (hasRun(root)) {
    const earlier = readRun(root);
    const sameRequest = earlier.plan?.['decision'] === judgement.decision && (earlier.fix?.instruction ?? null) === instruction;
    if (earlier.kind === 'fix' && earlier.pullRequest === pullRequest.number && earlier.fix?.head === pullRequest.headRefOid && earlier.plan !== undefined && sameRequest) {
      print({ ...earlier.plan, alreadyStarted: true });
      return 0;
    }
    const unpublished = listPullRequests(root).filter((data) => data.status === 'ready' && data.action !== 'close' && data.action !== 'rebase');
    if (0 < unpublished.length && !values.discard) {
      throw new Error(`${dataDirectory(root)} holds pull requests of another run that are ready and were not published: ${unpublished.map((data) => data.name).join(', ')}. Publish them with publish.ts, or start over with --discard.`);
    }
  }
  rmSync(dataDirectory(root), { recursive: true, force: true });
  removeWorktrees(root);

  git(['fetch', '--quiet', 'origin', pullRequest.baseRefName], root);
  const baseSha = git(['rev-parse', 'FETCH_HEAD'], root);
  const repository = currentRepository();
  const name = directoryName(pullRequest.headRefName, new Set());
  const files = filesOf(root, name);
  mkdirSync(files.directory, { recursive: true });

  const data = newPullRequest({
    name,
    // Until something else is decided for it, all that is done is to say what was found:
    // to the person who asked, or else to the one the pull request is handed to.
    action: 'comment',
    comment: instruction === null ? 'hand-over' : 'reply',
    kind: marker.kind,
    branch: pullRequest.headRefName,
    title: pullRequest.title,
    labels: pullRequest.labels.map((label) => label.name),
    automerge: { configured: marker.automerge, wanted: false },
    updates: marker.updates,
    pullRequest: pullRequest.number,
    head: pullRequest.headRefOid,
    reason: marker.reason ?? null,
    unresolved: marker.unresolved === true,
  });
  const untouched = marker.head === pullRequest.headRefOid;
  let fix: FixState = {
    name,
    url: pullRequest.url,
    head: pullRequest.headRefOid,
    untouched,
    instructed: instruction !== null,
    instruction,
    failingChecks: [],
    autoFixes: 0,
    rerunDone: false,
    allowed: { rerun: false, fix: false, split: false, rebuild: false },
  };

  if (judgement.decision === 'reply') {
    // Nothing is left to decide: the answer is the reason.
    data.note = judgement.reason;
    data.status = 'ready';
  } else {
    const { comments, failing } = judgement;
    saveLogs(files.logs, repository.name, failing);
    const autoFixes = comments.filter((body) => body.includes(COMMENT_MARKERS.fixAuto)).length;
    const rerunDone = comments.some((body) => body.includes(COMMENT_MARKERS.rerun(pullRequest.headRefOid)));
    fix = {
      ...fix,
      failingChecks: failing,
      autoFixes,
      rerunDone,
      allowed: {
        rerun: !rerunDone && failing.some((check) => check.run !== null),
        // A fix a person asked for is not counted.
        fix: marker.kind === 'individual' && (instruction !== null || autoFixes < MAX_AUTO_FIXES),
        split: marker.kind === 'group' && untouched,
        // What someone else pushed would be lost. A fix this plugin added is made again by the fixer.
        rebuild: untouched,
      },
    };
  }
  if (instruction !== null) {
    writeFileSync(files.instruction, `${instruction}\n`);
  }
  writePullRequest(root, data);

  const summary = {
    dataDirectory: dataDirectory(root),
    // Who publishes what the run prepares: a later job of the workflow, or the user.
    publishedBy: inWorkflow() ? 'workflow' : 'user',
    decision: judgement.decision,
    ...(judgement.decision === 'reply' ? { reason: judgement.reason } : {}),
    pullRequest: {
      name,
      number: pullRequest.number,
      url: pullRequest.url,
      kind: marker.kind,
      ...(marker.reason === undefined ? {} : { reason: marker.reason }),
      branch: pullRequest.headRefName,
      title: pullRequest.title,
      head: pullRequest.headRefOid,
      untouched,
      fixed: marker.fixed === true,
      baseRef: pullRequest.baseRefName,
      baseSha,
      dependencies: [...new Set(marker.updates.map((update) => update.depName))],
      dataFile: files.data,
    },
    instructed: instruction !== null,
    ...(instruction === null ? {} : { instructionFile: files.instruction }),
    failingChecks: fix.failingChecks,
    autoFixes: fix.autoFixes,
    rerunDone: fix.rerunDone,
    allowed: fix.allowed,
    detailsFile: files.details,
  };
  writeRun(root, {
    tool: 'dependency-updater',
    version: 2,
    kind: 'fix',
    repository: repository.name,
    baseRef: pullRequest.baseRefName,
    baseSha,
    renovateVersion: '',
    pullRequest: pullRequest.number,
    fix,
    plan: summary,
  });
  print(summary);
  return 0;
});
