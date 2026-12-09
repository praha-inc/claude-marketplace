/**
 * Records what a `fix` session decided to do about its pull request, as the actions that
 * work.ts prepares and publish.ts carries out.
 *
 * Usage: node decide.ts <session directory> rerun
 *        node decide.ts <session directory> isolate <dependency>...
 *        node decide.ts <session directory> fix
 *        node decide.ts <session directory> hand-over
 *
 * - `rerun`: the failure is unrelated to the updates. The failed jobs are run once more.
 * - `isolate`: these dependencies of a group broke the checks. Each gets a pull request of
 *   its own, in which it is updated and fixed. The group is not touched here: the next
 *   `update` run finds the isolated pull requests open and rebuilds the group without them.
 * - `fix`: an isolated pull request still fails. A further commit is added to it.
 * - `hand-over`: nothing more can be done here. What was found is posted for a person.
 *
 * One decision is made for a session. The exception is `hand-over`, which may follow a
 * decision whose actions were all abandoned.
 */
import path from 'node:path';

import {
  actionFiles,
  dependencyKey,
  errorMessage,
  isolatedAction,
  isolatedBranch,
  MAX_FIX_ATTEMPTS,
  nextActionId,
  readSession,
  writeSession,
} from './shared.ts';
import { carriedSummaries } from './summaries.ts';

import type { Action, Session, SessionPullRequest, Update } from './shared.ts';

const USAGE = [
  'Usage: node decide.ts <session directory> rerun',
  '       node decide.ts <session directory> isolate <dependency>...',
  '       node decide.ts <session directory> fix',
  '       node decide.ts <session directory> hand-over',
].join('\n');

const rerun = (session: Session, pullRequest: SessionPullRequest): Action[] => {
  const runs = [...new Set(pullRequest.failingChecks.map((check) => check.run).filter((run) => run !== null))];
  if (runs.length === 0) {
    throw new Error('None of the failed checks is a workflow run that can be run again.');
  }
  if (pullRequest.rerunDone) {
    throw new Error('The failed jobs of this commit were already run a second time. A failure that comes back is not a passing one.');
  }
  return [{ id: nextActionId(session.actions), type: 'rerun', status: 'prepared', note: null, pullRequest: pullRequest.number, runs }];
};

/**
 * One action for each dependency that is named, with every update of it in the group: the
 * same dependency is often declared in several files, and they move together.
 */
const isolate = (session: Session, { marker }: SessionPullRequest, names: string[]): Action[] => {
  if (marker.kind !== 'group') {
    throw new Error('The pull request is already an isolated one. Decide "fix" or "hand-over" instead.');
  }
  if (names.length === 0) {
    throw new Error('Name the dependencies to isolate, as they appear in "updates".');
  }

  const byDependency = new Map<string, Update[]>();
  for (const name of new Set(names)) {
    const updates = marker.updates.filter((update) => update.depName === name);
    if (updates.length === 0) {
      throw new Error(`The pull request has no update of "${name}". Its dependencies: ${[...new Set(marker.updates.map((update) => update.depName))].join(', ')}.`);
    }
    for (const update of updates) {
      byDependency.set(dependencyKey(update), [...(byDependency.get(dependencyKey(update)) ?? []), update]);
    }
  }

  // Two dependencies can share a name and a version, such as the `node` of a Dockerfile and
  // the one a workflow sets up. Each needs a branch of its own, so those name their source
  // too. Looked for among all dependencies of the group: the other one may be isolated by a
  // later run.
  const firstOfEach = new Map(marker.updates.toReversed().map((update) => [dependencyKey(update), update]));
  const plain = [...firstOfEach.values()].map((update) => isolatedBranch(marker.branch, update));
  const actions: Action[] = [];
  for (const updates of byDependency.values()) {
    const [first] = updates as [Update, ...Update[]];
    const shared = 1 < plain.filter((name) => name === isolatedBranch(marker.branch, first)).length;
    const branch = isolatedBranch(marker.branch, first, shared);
    actions.push({
      ...isolatedAction(
        nextActionId([...session.actions, ...actions]),
        marker,
        branch === marker.branch ? `${branch}-isolated` : branch,
        updates,
      ),
      // What the review of the group said the update changes goes with it.
      summaries: carriedSummaries(marker.summaries, updates),
    });
  }
  return actions;
};

const fix = (session: Session, pullRequest: SessionPullRequest): Action[] => {
  if (pullRequest.marker.kind !== 'isolated') {
    throw new Error('The pull request is a group. A fix goes to an isolated pull request: decide "isolate" with the dependencies that broke the checks.');
  }
  if (MAX_FIX_ATTEMPTS <= pullRequest.fixAttempts) {
    throw new Error(`${pullRequest.fixAttempts} fixes were already pushed to this pull request. Decide "hand-over" and say what was found.`);
  }
  return [{
    id: nextActionId(session.actions),
    type: 'fix',
    status: 'pending',
    note: null,
    pullRequest: pullRequest.number,
    branch: pullRequest.marker.branch,
    head: pullRequest.head,
    fixMessage: null,
  }];
};

const decide = (session: Session, pullRequest: SessionPullRequest, decision: string, names: string[]): Action[] => {
  switch (decision) {
    case 'rerun': {
      return rerun(session, pullRequest);
    }
    case 'isolate': {
      return isolate(session, pullRequest, names);
    }
    case 'fix': {
      return fix(session, pullRequest);
    }
    case 'hand-over': {
      return [{ id: nextActionId(session.actions), type: 'comment', status: 'prepared', note: null, pullRequest: pullRequest.number }];
    }
    default: {
      throw new Error(USAGE);
    }
  }
};

const main = (): number => {
  const [target, decision, ...names] = process.argv.slice(2);
  try {
    if (target === undefined || decision === undefined) {
      throw new Error(USAGE);
    }
    const directory = path.resolve(target);
    const session = readSession(directory);
    const { pullRequest } = session;
    if (session.kind !== 'fix' || pullRequest === null) {
      throw new Error('The session was not started by fetch-state.ts, so there is no pull request to decide about.');
    }
    // Handing over stays possible after the work that was decided on was abandoned.
    const givenUp = session.actions.every((action) => action.status === 'failed');
    if (0 < session.actions.length && !(decision === 'hand-over' && givenUp)) {
      throw new Error(`A decision was already made for this session: ${session.actions.map((action) => `${action.id} (${action.type}, ${action.status})`).join(', ')}.`);
    }

    const actions = decide(session, pullRequest, decision, names);
    session.actions.push(...actions);
    writeSession(directory, session);
    process.stdout.write(`${JSON.stringify({
      actions: actions.map((action) => ({
        id: action.id,
        type: action.type,
        status: action.status,
        ...(action.type === 'open' ? { kind: action.kind, branch: action.branch, title: action.title, updates: action.updates } : {}),
        // What is written here is posted with the action. For a pull request that is opened or fixed, it is what was
        // found out about the update, in parts: work.ts reads it when the action ends, and says what is wrong with it.
        // For the others it is the text of a comment.
        ...(action.type === 'open' || action.type === 'fix'
          ? { investigationFile: actionFiles(directory, action.id).investigation }
          : { notesFile: actionFiles(directory, action.id).notes }),
      })),
    }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

process.exitCode = main();
