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
  namesToReview,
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

const isWorkable = (action: Action): action is OpenAction | FixAction => {
  return action.type === 'open' || action.type === 'fix';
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

const begin = async (directory: string, session: Session, action: OpenAction | FixAction): Promise<number> => {
  const { worktree, review: reviewDirectory, changes: changesDirectory } = actionFiles(directory, action.id);
  if (existsSync(worktree)) {
    process.stderr.write(`The action ${action.id} was already begun in ${worktree}. Go on there, or abandon it first.\n`);
    return 1;
  }

  const start = action.type === 'open' ? session.baseSha : action.head;
  if (run('git', ['cat-file', '-e', `${start}^{commit}`]).status !== 0) {
    git(['fetch', '--quiet', 'origin', action.type === 'open' ? session.baseRef : action.branch]);
  }
  git(['worktree', 'add', '--detach', worktree, start]);

  // What whoever reviews the group is handed, so that its updates need not be retold: a file
  // for each unit of the review, with the updates to look at, what changed in them between
  // the two versions, and the other updates of the group in a few words.
  const toReview = action.type === 'open' ? namesToReview(action) : [];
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
    // The dependencies of a group to look at before anything is applied, and the units they are reviewed in, each with its file.
    ...(0 < toReview.length ? { toReview, reviews } : {}),
  });
  return 0;
};

const verify = async (directory: string, session: Session, action: OpenAction): Promise<number> => {
  const files = actionFiles(directory, action.id);
  if (!existsSync(files.worktree)) {
    process.stderr.write(`The action ${action.id} has no worktree. Run "begin" first.\n`);
    return 1;
  }
  if (existsSync(files.patch)) {
    process.stderr.write(`The updates of ${action.id} were already verified. What is changed now becomes its fix.\n`);
    return 1;
  }
  if (action.review !== undefined && !action.review.done) {
    process.stderr.write(`The updates of ${action.id} were not reviewed. Look at them as the skill says, then record the result with review.ts, with --hold for each dependency that is held back.\n`);
    return 1;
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
    return 1;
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
      return 1;
    }
  }

  print({
    verified: true,
    action: action.id,
    changedFiles: changed,
    ...(carries ? { carriedFix: true } : {}),
    ...(unexpected.length === 0 ? {} : { updatesRenovateDidNotReportBefore: unexpected }),
  });
  return 0;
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

const end = (directory: string, session: Session, action: OpenAction | FixAction, fixMessage: string | undefined, automerge: boolean): number => {
  const files = actionFiles(directory, action.id);
  if (!existsSync(files.worktree)) {
    process.stderr.write(`The action ${action.id} has no worktree. Run "begin" first.\n`);
    return 1;
  }
  if (action.type === 'open' && !existsSync(files.patch)) {
    process.stderr.write(`The updates of ${action.id} are not verified. Run "verify" first.\n`);
    return 1;
  }

  const changed = changedFiles(files.worktree);
  if (action.type === 'open' && existsSync(files.carried) && changed.length === 0) {
    process.stderr.write('The changes the pull request held besides its update are not in the worktree. Ending the action would drop them: abandon it instead.\n');
    return 1;
  }
  if (action.type === 'open' && action.kind === 'group' && 0 < changed.length) {
    process.stderr.write(
      `A group holds its updates and nothing else, but these files were changed after "verify": ${changed.join(', ')}. `
      + 'Undo them. Changes that make an update pass belong to an isolated pull request.\n',
    );
    return 1;
  }
  if (action.type === 'fix' && changed.length === 0) {
    process.stderr.write(`Nothing is changed in ${files.worktree}. Abandon the action when there is nothing to fix.\n`);
    return 1;
  }
  // The description of a pull request that waits for a decision has to say what is to be
  // decided. One that is rebuilt already says it, and publish.ts keeps what it says.
  if (action.type === 'open' && action.held === true && action.pullRequest === null && (!existsSync(files.notes) || readFileSync(files.notes, 'utf8').trim() === '')) {
    process.stderr.write(`The update of ${action.id} is held back, and ${files.notes} does not say why. Write there what a person has to decide, and where in the repository it shows.\n`);
    return 1;
  }
  // A pull request that is rebuilt keeps the subject its changes had.
  const message = (fixMessage ?? action.fixMessage ?? '').trim();
  if (0 < changed.length && message === '') {
    process.stderr.write('Changes were made that are not part of the update. Name them with --fix-message, as the subject of their commit.\n');
    return 1;
  }

  if (automerge) {
    const reason = whyNotAutomerge(session, action, 0 < changed.length);
    if (reason !== null) {
      process.stderr.write(`${reason}\n`);
      return 1;
    }
  }
  if (action.type === 'open' && action.kind === 'isolated') {
    action.automerge = automerge;
  }

  action.fixMessage = null;
  if (0 < changed.length) {
    writeFileSync(files.fixPatch, stagedPatch(files.worktree));
    action.fixMessage = message;
  }
  action.status = 'prepared';
  writeSession(directory, session);
  removeWorktree(files.worktree);

  print({ prepared: action.id, fixedFiles: changed, pendingActions: pending(session) });
  return 0;
};

const abandon = (directory: string, session: Session, action: Action, reason: string): number => {
  const files = actionFiles(directory, action.id);
  removeWorktree(files.worktree);
  rmSync(files.patch, { force: true });
  rmSync(files.fixPatch, { force: true });
  rmSync(files.carried, { force: true });
  action.status = 'failed';
  action.note = reason;
  writeSession(directory, session);

  print({ abandoned: action.id, pendingActions: pending(session) });
  return 0;
};

const main = async (): Promise<number> => {
  const { values, positionals } = parseArgs({
    options: { 'fix-message': { type: 'string' }, 'automerge': { type: 'boolean', default: false } },
    allowPositionals: true,
  });
  const [command, target, id, ...rest] = positionals;
  if (command === undefined || target === undefined || id === undefined) {
    process.stderr.write(`${USAGE}\n`);
    return 1;
  }

  try {
    const directory = path.resolve(target);
    const session = readSession(directory);
    const action = findAction(session, id);

    if (command === 'abandon') {
      if (rest.length === 0) {
        process.stderr.write('Say why the action is abandoned.\n');
        return 1;
      }
      return abandon(directory, session, action, rest.join(' '));
    }
    if (!isWorkable(action)) {
      process.stderr.write(`The action ${id} is of type "${action.type}", which needs no work.\n`);
      return 1;
    }
    if (action.status !== 'pending') {
      process.stderr.write(`The action ${id} is already ${action.status}.\n`);
      return 1;
    }

    switch (command) {
      case 'begin': {
        return await begin(directory, session, action);
      }
      case 'verify': {
        if (action.type !== 'open') {
          process.stderr.write(`The action ${id} adds a fix to an existing pull request, so it has no updates to verify.\n`);
          return 1;
        }
        return await verify(directory, session, action);
      }
      case 'end': {
        return end(directory, session, action, values['fix-message'], values.automerge);
      }
      default: {
        process.stderr.write(`${USAGE}\n`);
        return 1;
      }
    }
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

process.exitCode = await main();
