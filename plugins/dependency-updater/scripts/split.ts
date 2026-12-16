/**
 * Takes dependencies out of a group, into a pull request directory of their own. The name,
 * the branch and the title of the individual pull request are decided here, and never by
 * Claude, and what the readers wrote about the dependencies moves with them.
 *
 * Usage: node split.ts <group> --reason <reason> --dependency <name> [--dependency <name>]... [--into <individual>]
 *
 * - `--reason` is why the dependencies leave their group: failed, implicit, breaking,
 *   deprecated, improvement, decision or requested.
 * - `--dependency` names a dependency of the group, as its updates name it. Dependencies
 *   that are named together go into one pull request, named for the first.
 * - `--into` adds the dependencies to an individual pull request directory that was made in
 *   this run, instead of making one: dependencies that state the same thing, or that need
 *   one and the same change, belong together, also when they come from different groups.
 *
 * The group keeps the updates that are left, and has to be checked again with them: its
 * runner sets the declarations of what was taken out back, updates the lock file again and
 * runs check.ts. A group with no update left is not opened. When it has a pull request,
 * that one is closed.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { assignUnits } from './notes.ts';
import { directoryName } from './reconcile.ts';
import {
  checkoutRoot,
  CLOSE_NOTES,
  dependencyKey,
  filesOf,
  individualBranch,
  individualTitle,
  isReason,
  isRecord,
  listNames,
  listPullRequests,
  main,
  newPullRequest,
  print,
  readPullRequest,
  readRun,
  REASONS,
  removeWorktree,
  writeJson,
  writePullRequest,
} from './shared.ts';
import { summaryFiles } from './summaries.ts';

import type { PullRequestData, Update } from './shared.ts';

const USAGE = 'Usage: node split.ts <group> --reason <reason> --dependency <name> [--dependency <name>]... [--into <individual>]';

/**
 * The branch of a new individual pull request. Two dependencies can share a name and a
 * version, such as the `node` of a Dockerfile and the one a workflow sets up: each needs a
 * branch of its own, so those name their source too.
 */
const branchFor = (group: PullRequestData, first: Update, taken: Set<string>): string => {
  const every = [...group.updates, ...group.withheld];
  const firstOfEach = new Map(every.toReversed().map((update) => [dependencyKey(update), update]));
  const plain = [...firstOfEach.values()].map((update) => individualBranch(group.branch, update));
  const shared = 1 < plain.filter((name) => name === individualBranch(group.branch, first)).length;
  let branch = individualBranch(group.branch, first, shared);
  if (branch === group.branch) {
    branch = `${branch}-isolated`;
  }
  if (taken.has(branch)) {
    branch = individualBranch(group.branch, first, true);
  }
  if (taken.has(branch) || branch === group.branch) {
    throw new Error(`The branch ${branch} is already the branch of another pull request directory of this run. Add the dependency to that one with --into.`);
  }
  return branch;
};

/** Moves what the readers wrote about some dependencies from one pull request directory to another. */
const moveSummaries = (root: string, from: string, to: string, names: Set<string>): void => {
  for (const file of summaryFiles(root, from)) {
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      // finish.ts says what is wrong with it, where it is.
      continue;
    }
    if (!isRecord(value)) {
      continue;
    }
    const parts = (key: string): { moved: unknown[]; kept: unknown[] } => {
      const entries: unknown[] = Array.isArray(value[key]) ? value[key] : [];
      const isMoved = (entry: unknown): boolean => isRecord(entry) && typeof entry['depName'] === 'string' && names.has(entry['depName']);
      return { moved: entries.filter((entry) => isMoved(entry)), kept: entries.filter((entry) => !isMoved(entry)) };
    };
    const summaries = parts('summaries');
    const suggestions = parts('suggestions');
    if (summaries.moved.length === 0 && suggestions.moved.length === 0) {
      continue;
    }
    // A file of its own in the other directory, named for where it came from.
    const target = path.join(filesOf(root, to).summaries, `${from}-${path.basename(file)}`);
    writeJson(target, { summaries: summaries.moved, suggestions: suggestions.moved });
    writeJson(file, { ...value, summaries: summaries.kept, suggestions: suggestions.kept });
  }
};

process.exitCode = await main(() => {
  const { values, positionals } = parseArgs({
    options: { reason: { type: 'string' }, dependency: { type: 'string', multiple: true }, into: { type: 'string' } },
    allowPositionals: true,
  });
  const [groupName] = positionals;
  const names = [...new Set(values.dependency)];
  if (groupName === undefined || 1 < positionals.length || names.length === 0) {
    throw new Error(USAGE);
  }
  if (!isReason(values.reason)) {
    throw new Error(`--reason is one of ${REASONS.join(', ')}.`);
  }
  const root = checkoutRoot();
  const session = readRun(root);
  const group = readPullRequest(root, groupName);
  if (group.kind !== 'group') {
    throw new Error(`"${groupName}" is not a group: its dependencies are already in a pull request of their own.`);
  }
  if (group.status === 'ready' || group.status === 'abandoned') {
    throw new Error(`The group "${groupName}" is already ${group.status}.`);
  }
  // The pull request a fix run is about starts as one to comment on. Taking a dependency out rebuilds it.
  const rebuilds = session.kind === 'fix' && session.fix?.name === groupName;
  if (group.action !== 'open' && !rebuilds) {
    throw new Error(`The group "${groupName}" is one to ${group.action}: nothing is taken out of it.`);
  }
  if (rebuilds && session.fix?.allowed.split !== true) {
    throw new Error(`Nothing is taken out of "${groupName}": someone else pushed to its pull request, so it is not rebuilt. Hand it over with decide.ts, or answer the instruction.`);
  }
  const wanted = new Set(names);
  for (const name of names) {
    if (!group.updates.some((update) => update.depName === name)) {
      throw new Error(`The group has no update of "${name}". Its dependencies: ${[...new Set(group.updates.map((update) => update.depName))].join(', ')}.`);
    }
  }
  // A person closed the pull request of this rewrite. What decides that is on GitHub, and not what a reader found again.
  const refused = values.reason === 'improvement' ? names.filter((name) => group.turnedDown.includes(name)) : [];
  if (0 < refused.length) {
    throw new Error(`An improvement for ${refused.join(', ')} was turned down before, by closing its pull request, so ${1 < refused.length ? 'they stay' : 'it stays'} in the group. Record it as a suggestion in the summary file instead, and take out nothing for it.`);
  }
  const moved = group.updates.filter((update) => wanted.has(update.depName));
  const [first] = moved as [Update, ...Update[]];

  let individual: PullRequestData;
  if (values.into === undefined) {
    const others = listPullRequests(root);
    const branch = branchFor(group, first, new Set(others.map((data) => data.branch)));
    individual = newPullRequest({
      name: directoryName(branch, new Set(listNames(root))),
      action: 'open',
      kind: 'individual',
      branch,
      title: individualTitle(group.title, moved),
      labels: group.labels,
      automerge: { configured: group.automerge.configured, wanted: false },
      updates: [],
      reason: values.reason,
      note: `Taken out of the group ${group.branch}.`,
    });
  } else {
    individual = readPullRequest(root, values.into);
    if (individual.kind !== 'individual' || individual.action !== 'open' || individual.pullRequest !== null || individual.status === 'ready' || individual.status === 'abandoned') {
      throw new Error(`"${values.into}" is not an individual pull request directory of this run that is still being prepared.`);
    }
    if (individual.commits.start !== null) {
      throw new Error(`The work on "${values.into}" has begun, so nothing is added to it. Make a pull request directory of its own for these dependencies.`);
    }
    // Two versions of one dependency cannot be applied to one declaration at the same time.
    const held = new Set(individual.updates.map((update) => `${dependencyKey(update)}|${update.packageFile}`));
    const twice = moved.find((update) => held.has(`${dependencyKey(update)}|${update.packageFile}`));
    if (twice !== undefined) {
      throw new Error(`"${values.into}" already holds an update of ${twice.depName} in ${twice.packageFile}, to another version. Two versions of one dependency do not go into one pull request: leave --into out, and this update gets a pull request of its own.`);
    }
  }
  const files = filesOf(root, individual.name);
  mkdirSync(files.directory, { recursive: true });

  // The notes of the dependencies go with them, for whoever fixes the pull request to read.
  const groupFiles = filesOf(root, group.name);
  const movedNotes = group.notes.filter((entry) => wanted.has(entry.depName)).map((entry) => {
    if (entry.file === null) {
      return entry;
    }
    const file = path.join('notes', `${group.name}-${path.basename(entry.file)}`);
    mkdirSync(files.notes, { recursive: true });
    if (existsSync(path.join(groupFiles.directory, entry.file))) {
      // A file that a dependency which stays in the group shares is left there for it.
      const shared = group.notes.some((other) => other.file === entry.file && !wanted.has(other.depName));
      (shared ? copyFileSync : renameSync)(path.join(groupFiles.directory, entry.file), path.join(files.directory, file));
    }
    return { ...entry, file };
  });
  moveSummaries(root, group.name, individual.name, wanted);

  individual.updates = [...individual.updates, ...moved];
  individual.notes = [...individual.notes, ...movedNotes];
  individual.units = assignUnits(individual.updates, individual.notes);
  // A pull request merges on its own only when the configuration lets every update of it.
  individual.automerge = { configured: individual.updates.length === moved.length ? group.automerge.configured : individual.automerge.configured && group.automerge.configured, wanted: false };
  if (values.into !== undefined) {
    individual.title = individualTitle(individual.title, individual.updates);
  }
  writePullRequest(root, individual);

  group.updates = group.updates.filter((update) => !wanted.has(update.depName));
  group.withheld = [...group.withheld, ...moved];
  group.notes = group.notes.filter((entry) => !wanted.has(entry.depName));
  group.units = group.units.map((unit) => ({ ...unit, dependencies: unit.dependencies.filter((name) => !wanted.has(name)) })).filter((unit) => 0 < unit.dependencies.length);
  group.status = 'pending';
  let next: string;
  if (0 < group.updates.length) {
    group.action = 'open';
    next = `Start the runner of "${group.name}" again: it sets the declarations of what was taken out back, updates the lock file again, runs check.ts and the scripts of the repository.`;
    writePullRequest(root, group);
  } else if (group.pullRequest === null) {
    removeWorktree(root, groupFiles.worktree);
    rmSync(groupFiles.directory, { recursive: true, force: true });
    next = `The group "${group.name}" has no update left and is not opened: its directory is removed.`;
  } else {
    removeWorktree(root, groupFiles.worktree);
    group.action = 'close';
    group.status = 'ready';
    group.note = CLOSE_NOTES.moved;
    writePullRequest(root, group);
    next = `The group "${group.name}" has no update left: its pull request #${group.pullRequest} is closed when the run is published.`;
  }

  print({
    individual: {
      name: individual.name,
      branch: individual.branch,
      title: individual.title,
      reason: individual.reason,
      dependencies: [...new Set(individual.updates.map((update) => update.depName))],
      planFile: files.plan,
    },
    group: { name: group.name, updatesLeft: group.updates.length, next },
  });
  return 0;
});
