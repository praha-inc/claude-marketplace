/**
 * Records that the updates of a group were looked at one by one before they are applied,
 * and takes out the ones that are held back. Each `--hold` gets an action of its own, which
 * opens a pull request that holds nothing else and never merges on its own, so that a
 * person decides about it while the rest of the group goes on.
 *
 * Usage: node review.ts <session directory> <action> [--hold <dependency>[,<dependency>]...]...
 *
 * One `--hold` names the dependencies that are held back together, separated by commas,
 * such as a runtime and its types: they state the same thing, and a pull request with only
 * one of them would leave the repository on two versions. Every update of a dependency
 * that is named is taken out, in whatever file it is declared.
 *
 * Without `--hold`, nothing is held, and the review is recorded all the same: work.ts does
 * not verify a group whose updates nobody looked at.
 *
 * It can be run again for the same group until its updates are verified, to hold a
 * dependency that only showed a problem while it was applied. What was changed in the
 * worktree for that dependency has to be set back by whoever changed it.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import {
  actionFiles,
  branchPrefix,
  displayTarget,
  errorMessage,
  findAction,
  nextActionId,
  readSession,
  removeWorktree,
  semanticPrefix,
  slug,
  updateKey,
  writeSession,
} from './shared.ts';

import type { Action, OpenAction, Session, Update } from './shared.ts';

const USAGE = 'Usage: node review.ts <session directory> <action> [--hold <dependency>[,<dependency>]...]...';

/** What is turned down because it does not fit, as opposed to something that went wrong. */
class Refusal extends Error {}

/** The group an action is, when its updates can still be reviewed, or why they cannot. */
const reviewable = (directory: string, session: Session, action: Action): OpenAction => {
  if (session.kind !== 'update') {
    throw new Refusal('Only the groups of an `update` session are reviewed. A `fix` session takes a dependency out of its group with decide.ts.');
  }
  if (action.type !== 'open' || action.kind !== 'group') {
    throw new Refusal(`The action ${action.id} is not one that opens the pull request of a group, so it has no updates to review.`);
  }
  if (action.status !== 'pending') {
    throw new Refusal(`The action ${action.id} is already ${action.status}.`);
  }
  if (existsSync(actionFiles(directory, action.id).patch)) {
    throw new Refusal(`The updates of ${action.id} were already verified, so none of them can be taken out any more. Abandon the action when one of them must not be published.`);
  }
  return action;
};

/**
 * The actions that take the held dependencies out of a group: one for each `--hold`, with
 * every update of the dependencies it names.
 */
const holds = (group: OpenAction, sets: string[][], taken: Action[]): OpenAction[] => {
  const prefix = branchPrefix(group.branch);
  const titlePrefix = semanticPrefix(group.title);
  const branches = new Set(taken.flatMap((action) => ('branch' in action ? [action.branch] : [])));
  const named = new Set<string>();
  const actions: OpenAction[] = [];
  for (const names of sets) {
    for (const name of names) {
      if (!group.updates.some((update) => update.depName === name)) {
        throw new Refusal(`The group has no update of "${name}". Its dependencies: ${[...new Set(group.updates.map((update) => update.depName))].join(', ')}.`);
      }
      if (named.has(name)) {
        throw new Refusal(`"${name}" is named more than once. A dependency is held back in one pull request.`);
      }
      named.add(name);
    }
    const updates = group.updates.filter((update) => names.includes(update.depName));
    const first = updates[0] as Update;
    // Named for its first dependency, and told apart from a branch of that name by its source.
    let branch = `${prefix}${slug(first.depName)}-${slug(displayTarget(first))}`;
    if (branches.has(branch)) {
      branch = `${prefix}${slug(first.depName)}-${slug(first.datasource)}-${slug(displayTarget(first))}`;
    }
    if (branches.has(branch)) {
      throw new Refusal(`The session already has an action on the branch ${branch}.`);
    }
    branches.add(branch);
    const subject = names.length === 1 ? `dependency ${first.depName} to ${displayTarget(first)}` : names.join(', ');
    actions.push({
      id: nextActionId([...taken, ...actions]),
      type: 'open',
      kind: 'isolated',
      status: 'pending',
      note: null,
      branch,
      title: `${titlePrefix}${titlePrefix === '' ? 'Update' : 'update'} ${subject}`,
      labels: group.labels,
      automerge: false,
      updates,
      pullRequest: null,
      fixMessage: null,
      held: true,
    });
  }
  return actions;
};

const main = (): number => {
  const { values, positionals } = parseArgs({
    options: { hold: { type: 'string', multiple: true } },
    allowPositionals: true,
  });
  const [target, id] = positionals;
  if (target === undefined || id === undefined || 2 < positionals.length) {
    process.stderr.write(`${USAGE}\n`);
    return 1;
  }

  try {
    const directory = path.resolve(target);
    const session = readSession(directory);
    const group = reviewable(directory, session, findAction(session, id));
    const sets = (values.hold ?? []).map((value) => [...new Set(value.split(',').map((name) => name.trim()).filter((name) => name !== ''))]);
    if (sets.some((names) => names.length === 0)) {
      throw new Refusal('A --hold names no dependency.');
    }

    const held = holds(group, sets, session.actions);
    const taken = new Set(sets.flat());
    const withheld = group.updates.filter((update) => taken.has(update.depName));
    group.updates = group.updates.filter((update) => !taken.has(update.depName));
    group.withheld = [...(group.withheld ?? []), ...withheld.map((update) => updateKey(update))];
    group.review = { done: true, pending: (group.review?.pending ?? []).filter((key) => !group.withheld?.includes(key)) };
    session.actions.push(...held);

    // A group with nothing left is not built. An open pull request of it holds what is now
    // held back, so it is closed, as the next run would close it.
    let emptied = false;
    if (group.updates.length === 0) {
      emptied = true;
      removeWorktree(actionFiles(directory, group.id).worktree);
      const index = session.actions.indexOf(group);
      if (group.pullRequest === null) {
        group.status = 'failed';
        group.note = 'Every update of this group is held back, each in a pull request of its own.';
      } else {
        session.actions[index] = {
          id: group.id,
          type: 'close',
          status: 'prepared',
          note: null,
          pullRequest: group.pullRequest,
          branch: group.branch,
          reason: 'Every update of this group is now held back in a pull request of its own.',
        };
      }
    }

    writeSession(directory, session);
    process.stdout.write(`${JSON.stringify({
      reviewed: group.id,
      // What is left of the group, which is what is applied and verified.
      updates: group.updates,
      ...(emptied ? { group: 'Nothing is left of the group, so there is nothing to apply for it. Its action needs no further command.' } : {}),
      held: held.map((action) => ({
        id: action.id,
        type: action.type,
        kind: action.kind,
        branch: action.branch,
        title: action.title,
        updates: action.updates,
        // What is written here is the description of the pull request: why the update is held back.
        notesFile: actionFiles(directory, action.id).notes,
      })),
      pendingActions: session.actions.filter((action) => action.status === 'pending').map((action) => action.id),
    }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return error instanceof Refusal ? 2 : 1;
  }
};

process.exitCode = main();
