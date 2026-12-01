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
 *   What the update changes in the files under `.github/` was worked out by fetch-state.ts,
 *   and is handed to the action as the patch work.ts applies.
 * - `fix`: an isolated pull request still fails. A further commit is added to it.
 * - `hand-over`: nothing more can be done here. What was found is posted for a person.
 *
 * One decision is made for a session. The exception is `hand-over`, which may follow a
 * decision whose actions were all abandoned.
 */
import { copyFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import {
  actionFiles,
  dependencyKey,
  displayTarget,
  errorMessage,
  MAX_FIX_ATTEMPTS,
  nextActionId,
  readSession,
  semanticPrefix,
  slug,
  writeSession,
} from './shared.ts';

import type { Action, Session, SessionPullRequest, Update } from './shared.ts';

const USAGE = [
  'Usage: node decide.ts <session directory> rerun',
  '       node decide.ts <session directory> isolate <dependency>...',
  '       node decide.ts <session directory> fix',
  '       node decide.ts <session directory> hand-over',
].join('\n');

class Refusal extends Error {}

const APPLIED_PATCH = /^isolate-\d+\.applied\.patch$/;

const rerun = (session: Session, pullRequest: SessionPullRequest): Action[] => {
  const runs = [...new Set(pullRequest.failingChecks.map((check) => check.run).filter((run) => run !== null))];
  if (runs.length === 0) {
    throw new Refusal('None of the failed checks is a workflow run that can be run again.');
  }
  if (pullRequest.rerunDone) {
    throw new Refusal('The failed jobs of this commit were already run a second time. A failure that comes back is not a passing one.');
  }
  return [{ id: nextActionId(session), type: 'rerun', status: 'prepared', note: null, pullRequest: pullRequest.number, runs }];
};

/**
 * One action for each dependency that is named, with every update of it in the group: the
 * same dependency is often declared in several files, and they move together.
 */
const isolate = (directory: string, session: Session, pullRequest: SessionPullRequest, names: string[]): Action[] => {
  const { marker } = pullRequest;
  if (marker.kind !== 'group') {
    throw new Refusal('The pull request is already an isolated one. Decide "fix" or "hand-over" instead.');
  }
  if (names.length === 0) {
    throw new Refusal('Name the dependencies to isolate, as they appear in "updates".');
  }

  const byDependency = new Map<string, Update[]>();
  for (const name of new Set(names)) {
    const updates = marker.updates.filter((update) => update.depName === name);
    if (updates.length === 0) {
      throw new Refusal(`The pull request has no update of "${name}". Its dependencies: ${[...new Set(marker.updates.map((update) => update.depName))].join(', ')}.`);
    }
    for (const update of updates) {
      byDependency.set(dependencyKey(update), [...(byDependency.get(dependencyKey(update)) ?? []), update]);
    }
  }

  // The part of the name of the group's branch that the repository's branches share, such as `deps/`.
  const branchPrefix = marker.branch.includes('/') ? marker.branch.slice(0, marker.branch.indexOf('/') + 1) : '';
  const titlePrefix = semanticPrefix(marker.title);
  // Two dependencies can share a name and a version, such as the `node` of a Dockerfile and
  // the one a workflow sets up. Each needs a branch of its own, so those name their source too.
  const branchOf = (update: Update, withSource: boolean): string => {
    return `${branchPrefix}${slug(update.depName)}-${withSource ? `${slug(update.datasource)}-` : ''}${slug(displayTarget(update))}`;
  };
  // Looked for among all dependencies of the group: the other one may be isolated by a later run.
  const firstOfEach = new Map<string, Update>();
  for (const update of marker.updates) {
    if (!firstOfEach.has(dependencyKey(update))) {
      firstOfEach.set(dependencyKey(update), update);
    }
  }
  const plain = [...firstOfEach.values()].map((update) => branchOf(update, false));
  const actions: Action[] = [];
  for (const [dependency, updates] of byDependency) {
    const first = updates[0] as Update;
    const target = displayTarget(first);
    const branch = branchOf(first, 1 < plain.filter((name) => name === branchOf(first, false)).length);
    const id = `a${session.actions.length + actions.length + 1}`;
    const applied = pullRequest.appliedPatches.find((patch) => patch.dependency === dependency);
    // An action that was given up before may have had this id, and its patch is not this one's.
    rmSync(actionFiles(directory, id).applied, { force: true });
    // The name is the one fetch-state.ts gives its patches: one of another form would be a file from elsewhere.
    if (applied !== undefined && APPLIED_PATCH.test(applied.file)) {
      copyFileSync(path.join(directory, applied.file), actionFiles(directory, id).applied);
    }
    actions.push({
      id,
      type: 'open',
      kind: 'isolated',
      status: 'pending',
      note: null,
      branch: branch === marker.branch ? `${branch}-isolated` : branch,
      title: `${titlePrefix}${titlePrefix === '' ? 'Update' : 'update'} dependency ${first.depName} to ${target}`,
      labels: marker.labels,
      automerge: false,
      updates,
      pullRequest: null,
      fixMessage: null,
    });
  }
  return actions;
};

const fix = (session: Session, pullRequest: SessionPullRequest): Action[] => {
  if (pullRequest.marker.kind !== 'isolated') {
    throw new Refusal('The pull request is a group. A fix goes to an isolated pull request: decide "isolate" with the dependencies that broke the checks.');
  }
  if (MAX_FIX_ATTEMPTS <= pullRequest.fixAttempts) {
    throw new Refusal(`${pullRequest.fixAttempts} fixes were already pushed to this pull request. Decide "hand-over" and say what was found.`);
  }
  return [{
    id: nextActionId(session),
    type: 'fix',
    status: 'pending',
    note: null,
    pullRequest: pullRequest.number,
    branch: pullRequest.marker.branch,
    head: pullRequest.head,
    fixMessage: null,
  }];
};

const main = (): number => {
  const [target, decision, ...names] = process.argv.slice(2);
  if (target === undefined || decision === undefined) {
    process.stderr.write(`${USAGE}\n`);
    return 1;
  }

  try {
    const directory = path.resolve(target);
    const session = readSession(directory);
    const { pullRequest } = session;
    if (session.kind !== 'fix' || pullRequest === null) {
      process.stderr.write('The session was not started by fetch-state.ts, so there is no pull request to decide about.\n');
      return 1;
    }
    // Handing over stays possible after the work that was decided on was abandoned.
    const givenUp = session.actions.every((action) => action.status === 'failed');
    if (0 < session.actions.length && !(decision === 'hand-over' && givenUp)) {
      process.stderr.write(`A decision was already made for this session: ${session.actions.map((action) => `${action.id} (${action.type}, ${action.status})`).join(', ')}.\n`);
      return 1;
    }

    let actions: Action[];
    switch (decision) {
      case 'rerun': {
        actions = rerun(session, pullRequest);
        break;
      }
      case 'isolate': {
        actions = isolate(directory, session, pullRequest, names);
        break;
      }
      case 'fix': {
        actions = fix(session, pullRequest);
        break;
      }
      case 'hand-over': {
        actions = [{ id: nextActionId(session), type: 'comment', status: 'prepared', note: null, pullRequest: pullRequest.number }];
        break;
      }
      default: {
        process.stderr.write(`${USAGE}\n`);
        return 1;
      }
    }

    session.actions.push(...actions);
    writeSession(directory, session);
    process.stdout.write(`${JSON.stringify({
      actions: actions.map((action) => ({
        id: action.id,
        type: action.type,
        status: action.status,
        ...(action.type === 'open' ? { kind: action.kind, branch: action.branch, title: action.title, updates: action.updates } : {}),
        // What is written here is posted with the action: in the description for a new pull request, as a comment otherwise.
        notesFile: actionFiles(directory, action.id).notes,
      })),
    }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return error instanceof Refusal ? 2 : 1;
  }
};

process.exitCode = main();
