/**
 * Prepares one action of a session in a git worktree of its own, so that the working tree
 * of the user is never touched, and turns what was changed there into patches that
 * publish.ts applies later.
 *
 * Usage: node work.ts begin <session directory> <action>
 *        node work.ts verify <session directory> <action>
 *        node work.ts end <session directory> <action> [--fix-message <message>] [--automerge]
 *        node work.ts abandon <session directory> <action> <reason>
 *
 * - `begin` creates the worktree: at the base branch for an action that opens a pull
 *   request, and at the head of the pull request for one that fixes it. For a group with
 *   updates to review, it reads what changed in them between the two versions, splits the
 *   review into units, and writes the file each unit is given.
 * - `verify` checks that the updates of an `open` action were applied, by asking Renovate
 *   again in the worktree: an update that was applied is no longer reported. For a group it
 *   also checks that its updates were reviewed, which review.ts records, and that none the
 *   review took out was applied all the same. The changes so far become the first patch,
 *   the one that only updates. For an isolated pull request that is rebuilt, it then puts
 *   back what the pull request held besides its update.
 * - `end` saves whatever was changed after that as the second patch, the one that makes the
 *   update pass, and removes the worktree. Only an isolated pull request may have one. With
 *   `--automerge` it asks for that pull request to merge on its own, which publish.ts only
 *   grants for a dependency taken out of a group that merges on its own.
 * - `abandon` gives the action up and says why.
 *
 * The two patches become two commits, so that a reviewer can read the fix apart from the
 * update it belongs to.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { saveChanges } from './changes.ts';
import { detect, detectedKeys, isExactVersion } from './detect.ts';
import {
  actionFiles,
  errorMessage,
  findAction,
  git,
  gitRaw,
  readSession,
  removeWorktree,
  rewritesDeclaration,
  run,
  slug,
  updateKey,
  writeSession,
} from './shared.ts';
import { reviewUnits } from './units.ts';

import type { Changes } from './changes.ts';
import type { Action, FixAction, OpenAction, Session } from './shared.ts';

/** The identity of the commit that marks, inside the worktree only, where the update ends. */
const LOCAL_IDENTITY = ['-c', 'user.name=dependency-updater', '-c', 'user.email=dependency-updater@localhost'];

const USAGE = [
  'Usage: node work.ts begin <session directory> <action>',
  '       node work.ts verify <session directory> <action>',
  '       node work.ts end <session directory> <action> [--fix-message <message>] [--automerge]',
  '       node work.ts abandon <session directory> <action> <reason>',
].join('\n');

/** The names of the dependencies of a group that its review has to look at, or none when it is done. */
const namesToReview = (action: OpenAction | FixAction): string[] => {
  if (action.type !== 'open' || action.review === undefined || action.review.done) {
    return [];
  }
  const pending = new Set(action.review.pending);
  return [...new Set(action.updates.filter((update) => pending.has(updateKey(update))).map((update) => update.depName))];
};

const print = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
};

const pending = (session: Session): string[] => {
  return session.actions.filter((action) => action.status === 'pending').map((action) => action.id);
};

/** The paths that differ from HEAD in the worktree, tracked or not. */
const changedFiles = (worktree: string): string[] => {
  // Separated by NUL, which leaves the paths as they are: otherwise git quotes the unusual ones.
  const entries = gitRaw(['status', '--porcelain', '-z', '--untracked-files=all'], worktree).split('\0');
  const files: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] ?? '';
    if (entry === '') {
      continue;
    }
    files.push(entry.slice(3));
    // A rename or a copy is followed by the path it came from, which is not a changed file of its own.
    if (/^[RC]|^.[RC]/.test(entry)) {
      index += 1;
    }
  }
  return files;
};

/** Stages everything and returns the staged difference from HEAD as a patch. */
const stagedPatch = (worktree: string): string => {
  git(['add', '--all'], worktree);
  return gitRaw(['diff', '--cached', '--binary', 'HEAD'], worktree);
};

const begin = async (directory: string, session: Session, action: OpenAction | FixAction): Promise<void> => {
  const { worktree, review: reviewDirectory, changes: changesDirectory } = actionFiles(directory, action.id);
  if (existsSync(worktree)) {
    throw new Error(`The action ${action.id} was already begun in ${worktree}. Go on there, or abandon it first.`);
  }

  const start = action.type === 'open' ? session.baseSha : action.head;
  if (run('git', ['cat-file', '-e', `${start}^{commit}`]).status !== 0) {
    git(['fetch', '--quiet', 'origin', action.type === 'open' ? session.baseRef : action.branch]);
  }
  git(['worktree', 'add', '--detach', worktree, start]);

  // What whoever reviews the group is handed, so that its updates need not be retold: a file
  // for each unit of the review, with the updates to look at, what changed in them between
  // the two versions, and the other updates of the group in a few words.
  const toReview = namesToReview(action);
  const reviews: { file: string; dependencies: string[]; closely: boolean }[] = [];
  if (action.type === 'open' && 0 < toReview.length) {
    let changes: Changes[] | string;
    try {
      changes = await saveChanges(changesDirectory, action.updates, toReview);
    } catch (error) {
      // A review without the changes still looks at the repository.
      changes = `What changed could not be read: ${errorMessage(error)}`;
    }
    rmSync(reviewDirectory, { recursive: true, force: true });
    mkdirSync(reviewDirectory, { recursive: true });
    for (const [index, unit] of reviewUnits(action.updates, toReview).entries()) {
      const file = path.join(reviewDirectory, `${String(index + 1).padStart(2, '0')}-${slug(unit.label)}.json`);
      const names = new Set(unit.names);
      writeFileSync(file, `${JSON.stringify({
        toReview: unit.names,
        closely: unit.closely,
        updates: action.updates.filter((update) => names.has(update.depName)),
        others: action.updates.filter((update) => !names.has(update.depName)).map((update) => ({
          depName: update.depName,
          packageFile: update.packageFile,
          currentValue: update.currentValue,
          newValue: update.newValue,
          updateType: update.updateType,
        })),
        changes: typeof changes === 'string' ? changes : changes.filter((entry) => names.has(entry.depName)),
      }, null, 2)}\n`);
      reviews.push({ file, dependencies: unit.names, closely: unit.closely });
    }
  }

  print({
    worktree,
    action: action.id,
    type: action.type,
    ...(action.type === 'open'
      ? { kind: action.kind, branch: action.branch, title: action.title, updates: action.updates }
      : { pullRequest: action.pullRequest, branch: action.branch }),
    // The units the new updates of a group are reviewed in before anything is applied, each with its file.
    ...(0 < reviews.length ? { reviews } : {}),
  });
};

/** Whether the updates of an action are applied. What is wrong is printed, for whoever applied them to correct. */
const verify = async (directory: string, session: Session, action: OpenAction): Promise<boolean> => {
  const files = actionFiles(directory, action.id);
  if (existsSync(files.patch)) {
    throw new Error(`The updates of ${action.id} were already verified. What is changed now becomes its fix.`);
  }
  if (action.review !== undefined && !action.review.done) {
    throw new Error(`The updates of ${action.id} were not reviewed. Look at them as the skill says, then record the result with review.ts, with --hold for each dependency that is held back.`);
  }

  const changed = changedFiles(files.worktree);
  const problems: string[] = [];
  if (changed.length === 0) {
    problems.push('Nothing is changed in the worktree.');
  }
  for (const update of action.updates) {
    if (rewritesDeclaration(update) && !changed.includes(update.packageFile)) {
      problems.push(`${update.packageFile} is not changed, but ${update.depName} is declared there.`);
    }
  }

  // With the Renovate the session began with, when the session names one that can be run as it is.
  const version = isExactVersion(session.renovateVersion) ? session.renovateVersion : undefined;
  const keys = new Set(detectedKeys(await detect(files.worktree, version)));
  for (const update of action.updates) {
    if (keys.has(updateKey(update))) {
      problems.push(
        `Renovate still reports ${update.depName} in ${update.packageFile} as not updated to ${update.newValue ?? update.newDigest ?? ''}.`,
      );
    }
  }
  // What the review took out is still to be reported: it goes into a pull request of its own.
  for (const key of (action.withheld ?? []).filter((held) => !keys.has(held))) {
    const [, packageFile = '', depName = ''] = key.split('|');
    problems.push(`${depName} in ${packageFile} was held back by the review, but is updated here all the same. Set its declaration back, and update the lock file again.`);
  }
  if (0 < problems.length) {
    print({ verified: false, action: action.id, problems, changedFiles: changed });
    return false;
  }

  // Not a failure: Renovate may report an update again in another form once a file moved on,
  // and a release may have come out since the session began. But it is worth a look.
  // Only an `update` session knows what Renovate reported before anything was changed.
  const baseline = new Set(session.baseline);
  const unexpected = session.kind === 'update' ? [...keys].filter((key) => !baseline.has(key)) : [];

  writeFileSync(files.patch, stagedPatch(files.worktree));
  // Marks where the update ends, so that what is changed from here on can be told apart.
  // Hooks are skipped: the commit never leaves the worktree.
  git([...LOCAL_IDENTITY, 'commit', '--quiet', '--no-verify', '--message', action.title], files.worktree);

  // A pull request that is rebuilt gets back what it held besides its update, as it was.
  const carries = existsSync(files.carried);
  if (carries) {
    const applied = run('git', ['apply', '--index', files.carried], { cwd: files.worktree });
    if (applied.status !== 0) {
      print({
        verified: true,
        action: action.id,
        changedFiles: changed,
        carriedFix: false,
        problems: [
          'The changes the pull request held besides its update no longer apply to the base branch. '
          + 'Abandon the action and say so: the pull request stays as it is, for a person to bring up to date.',
          applied.stderr.trim(),
        ],
      });
      return false;
    }
  }

  print({
    verified: true,
    action: action.id,
    changedFiles: changed,
    ...(carries ? { carriedFix: true } : {}),
    ...(unexpected.length === 0 ? {} : { updatesRenovateDidNotReportBefore: unexpected }),
  });
  return true;
};

/**
 * Why a pull request with this action's fix may not be asked to merge on its own, or null.
 * It is asked for by whoever judged the fix, and decided by publish.ts, which reads from
 * GitHub whether the configuration lets the group merge on its own.
 */
const whyNotAutomerge = (session: Session, action: OpenAction | FixAction, fixed: boolean): string | null => {
  if (action.type !== 'open' || action.kind !== 'isolated' || session.kind !== 'fix') {
    return 'Only a pull request that isolates a dependency of a group can be asked to merge on its own with --automerge.';
  }
  if (session.pullRequest?.marker.kind !== 'group' || !session.pullRequest.marker.automerge) {
    return 'The Renovate configuration does not let the group merge on its own, so a dependency taken out of it does not either.';
  }
  return fixed ? null : 'There is no fix: a pull request that fails its checks waits for a person.';
};

const end = (directory: string, session: Session, action: OpenAction | FixAction, fixMessage: string | undefined, automerge: boolean): void => {
  const files = actionFiles(directory, action.id);
  if (action.type === 'open' && !existsSync(files.patch)) {
    throw new Error(`The updates of ${action.id} are not verified. Run "verify" first.`);
  }

  const changed = changedFiles(files.worktree);
  const fixed = 0 < changed.length;
  if (action.type === 'open' && existsSync(files.carried) && !fixed) {
    throw new Error('The changes the pull request held besides its update are not in the worktree. Ending the action would drop them: abandon it instead.');
  }
  if (action.type === 'open' && action.kind === 'group' && fixed) {
    throw new Error(
      `A group holds its updates and nothing else, but these files were changed after "verify": ${changed.join(', ')}. `
      + 'Undo them. Changes that make an update pass belong to an isolated pull request.',
    );
  }
  if (action.type === 'fix' && !fixed) {
    throw new Error(`Nothing is changed in ${files.worktree}. Abandon the action when there is nothing to fix.`);
  }
  // The description of a pull request that waits for a decision has to say what is to be
  // decided. One that is rebuilt already says it, and publish.ts keeps what it says.
  if (action.type === 'open' && action.held === true && action.pullRequest === null && (!existsSync(files.notes) || readFileSync(files.notes, 'utf8').trim() === '')) {
    throw new Error(`The update of ${action.id} is held back, and ${files.notes} does not say why. Write there what a person has to decide, and where in the repository it shows.`);
  }
  // A pull request that is rebuilt keeps the subject its changes had.
  const message = (fixMessage ?? action.fixMessage ?? '').trim();
  if (fixed && message === '') {
    throw new Error('Changes were made that are not part of the update. Name them with --fix-message, as the subject of their commit.');
  }
  const refusal = automerge ? whyNotAutomerge(session, action, fixed) : null;
  if (refusal !== null) {
    throw new Error(refusal);
  }

  if (action.type === 'open' && action.kind === 'isolated') {
    action.automerge = automerge;
  }
  action.fixMessage = fixed ? message : null;
  if (fixed) {
    writeFileSync(files.fixPatch, stagedPatch(files.worktree));
  }
  action.status = 'prepared';
  writeSession(directory, session);
  removeWorktree(files.worktree);

  print({ prepared: action.id, fixedFiles: changed, pendingActions: pending(session) });
};

const abandon = (directory: string, session: Session, action: Action, reason: string): void => {
  const files = actionFiles(directory, action.id);
  removeWorktree(files.worktree);
  rmSync(files.patch, { force: true });
  rmSync(files.fixPatch, { force: true });
  rmSync(files.carried, { force: true });
  action.status = 'failed';
  action.note = reason;
  writeSession(directory, session);

  print({ abandoned: action.id, pendingActions: pending(session) });
};

const main = async (): Promise<number> => {
  try {
    const { values, positionals } = parseArgs({
      options: { 'fix-message': { type: 'string' }, 'automerge': { type: 'boolean', default: false } },
      allowPositionals: true,
    });
    const [command = '', target, id, ...rest] = positionals;
    if (!['begin', 'verify', 'end', 'abandon'].includes(command) || target === undefined || id === undefined) {
      throw new Error(USAGE);
    }
    const directory = path.resolve(target);
    const session = readSession(directory);
    const action = findAction(session, id);

    if (command === 'abandon') {
      if (rest.length === 0) {
        throw new Error('Say why the action is abandoned.');
      }
      abandon(directory, session, action, rest.join(' '));
      return 0;
    }
    if (action.type !== 'open' && action.type !== 'fix') {
      throw new Error(`The action ${id} is of type "${action.type}", which needs no work.`);
    }
    if (action.status !== 'pending') {
      throw new Error(`The action ${id} is already ${action.status}.`);
    }
    if (command === 'begin') {
      await begin(directory, session, action);
      return 0;
    }
    if (!existsSync(actionFiles(directory, id).worktree)) {
      throw new Error(`The action ${id} has no worktree. Run "begin" first.`);
    }
    if (command === 'end') {
      end(directory, session, action, values['fix-message'], values.automerge);
      return 0;
    }
    if (action.type !== 'open') {
      throw new Error(`The action ${id} adds a fix to an existing pull request, so it has no updates to verify.`);
    }
    return (await verify(directory, session, action)) ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

process.exitCode = await main();
