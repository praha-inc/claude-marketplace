/**
 * Records that the updates of a group were looked at before they are applied, and takes out
 * the ones that are held back. Each set that is held gets an action of its own, which opens
 * a pull request that holds nothing else and never merges on its own, while the rest of the
 * group goes on.
 *
 * Usage: node review.ts <session directory> <action> [--hold <dependency>[,<dependency>]...]... [--fix <dependency>[,<dependency>]...]...
 *
 * - `--hold`: the update has to wait for a person to decide, such as one of a version the
 *   repository also states in a place the update does not reach.
 * - `--fix`: the update can go in once the code of the repository is changed, and nothing
 *   else holds it. The `fix` skill makes that change on its pull request.
 *
 * One option names the dependencies that are held back together, separated by commas, such
 * as a runtime and its types: a pull request with only one of them would leave the
 * repository on two versions. Every update of a dependency that is named is taken out, in
 * whatever file it is declared.
 *
 * Without either, nothing is held, and the review is recorded all the same: work.ts does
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
  errorMessage,
  findAction,
  isolatedAction,
  isolatedBranch,
  nextActionId,
  removeWorktree,
  updateKey,
  updateSession,
} from './shared.ts';

import type { Action, OpenAction, Session, Update } from './shared.ts';

const USAGE = 'Usage: node review.ts <session directory> <action> [--hold <dependency>[,<dependency>]...]... [--fix <dependency>[,<dependency>]...]...';

/** The dependencies that are held back together, and whether a change to the code is all they wait for. */
type HeldSet = { names: string[]; needsFix: boolean };

/** The group an action is, when its updates can still be reviewed. */
const reviewable = (directory: string, session: Session, action: Action): OpenAction => {
  if (session.kind !== 'update') {
    throw new Error('Only the groups of an `update` session are reviewed. A `fix` session takes a dependency out of its group with decide.ts.');
  }
  if (action.type !== 'open' || action.kind !== 'group') {
    throw new Error(`The action ${action.id} is not one that opens the pull request of a group, so it has no updates to review.`);
  }
  if (action.status !== 'pending') {
    throw new Error(`The action ${action.id} is already ${action.status}.`);
  }
  if (existsSync(actionFiles(directory, action.id).patch)) {
    throw new Error(`The updates of ${action.id} were already verified, so none of them can be taken out any more. Abandon the action when one of them must not be published.`);
  }
  return action;
};

/**
 * The actions that take the held dependencies out of a group: one for each set, with
 * every update of the dependencies it names.
 */
const holds = (group: OpenAction, sets: HeldSet[], taken: Action[]): OpenAction[] => {
  const branches = new Set(taken.flatMap((action) => ('branch' in action ? [action.branch] : [])));
  const named = new Set<string>();
  const actions: OpenAction[] = [];
  for (const { names, needsFix } of sets) {
    for (const name of names) {
      if (!group.updates.some((update) => update.depName === name)) {
        throw new Error(`The group has no update of "${name}". Its dependencies: ${[...new Set(group.updates.map((update) => update.depName))].join(', ')}.`);
      }
      if (named.has(name)) {
        throw new Error(`"${name}" is named more than once. A dependency is held back in one pull request.`);
      }
      named.add(name);
    }
    const updates = group.updates.filter((update) => names.includes(update.depName));
    const [first] = updates as [Update, ...Update[]];
    // Named for its first dependency, and told apart from a branch of that name by its source.
    const plain = isolatedBranch(group.branch, first);
    const branch = branches.has(plain) ? isolatedBranch(group.branch, first, true) : plain;
    if (branches.has(branch)) {
      throw new Error(`The session already has an action on the branch ${branch}.`);
    }
    branches.add(branch);
    actions.push({ ...isolatedAction(nextActionId([...taken, ...actions]), group, branch, updates), held: true, ...(needsFix ? { needsFix: true } : {}) });
  }
  return actions;
};

/** The sets an option names, one for each time it is given. */
const setsOf = (values: string[] | undefined, needsFix: boolean): HeldSet[] => {
  return (values ?? []).map((value) => ({
    names: [...new Set(value.split(',').map((name) => name.trim()).filter((name) => name !== ''))],
    needsFix,
  }));
};

const main = (): number => {
  try {
    const { values, positionals } = parseArgs({
      options: { hold: { type: 'string', multiple: true }, fix: { type: 'string', multiple: true } },
      allowPositionals: true,
    });
    const [target, id] = positionals;
    if (target === undefined || id === undefined || 2 < positionals.length) {
      throw new Error(USAGE);
    }
    const directory = path.resolve(target);
    const sets = [...setsOf(values.hold, false), ...setsOf(values.fix, true)];
    if (sets.some(({ names }) => names.length === 0)) {
      throw new Error('A --hold or a --fix names no dependency.');
    }

    // Read and written as one step: actions of the session may be ending at the same time.
    const result = updateSession(directory, (session) => {
      const group = reviewable(directory, session, findAction(session, id));
      const held = holds(group, sets, session.actions);
      const taken = new Set(sets.flatMap(({ names }) => names));
      const withheld = group.updates.filter((update) => taken.has(update.depName)).map((update) => updateKey(update));
      group.updates = group.updates.filter((update) => !taken.has(update.depName));
      group.withheld = [...(group.withheld ?? []), ...withheld];
      group.review = { done: true, pending: (group.review?.pending ?? []).filter((key) => !group.withheld?.includes(key)) };
      session.actions.push(...held);

      // A group with nothing left is not built. An open pull request of it holds what is now
      // held back, so it is closed, as the next run would close it.
      const emptied = group.updates.length === 0;
      if (emptied) {
        if (group.pullRequest === null) {
          group.status = 'failed';
          group.note = 'Every update of this group is held back, each in a pull request of its own.';
        } else {
          session.actions[session.actions.indexOf(group)] = {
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

      return {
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
          // Whether a change to the code is all the update waits for, which the `fix` skill then makes.
          needsFix: action.needsFix === true,
          updates: action.updates,
          // What is written here is the description of the pull request: why the update is held back.
          notesFile: actionFiles(directory, action.id).notes,
        })),
        pendingActions: session.actions.filter((action) => action.status === 'pending').map((action) => action.id),
      };
    });
    // After the session is written: removing a worktree takes longer than a change to the session may.
    if ('group' in result) {
      removeWorktree(actionFiles(directory, result.reviewed).worktree);
    }

    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

process.exitCode = main();
