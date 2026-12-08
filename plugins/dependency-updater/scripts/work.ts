/**
 * Prepares one action of a session in a git worktree of its own, so that the working tree
 * of the user is never touched, and turns what was changed there into patches that
 * publish.ts applies later.
 *
 * Usage: node work.ts begin <session directory> <action>
 *        node work.ts describe <session directory> <action>
 *        node work.ts verify <session directory> <action>
 *        node work.ts end <session directory> <action> [--fix-message <message>] [--automerge]
 *        node work.ts abandon <session directory> <action> <reason>
 *
 * - `begin` creates the worktree: at the base branch for an action that opens a pull
 *   request, and at the head of the pull request for one that fixes it. The submodules the
 *   checkout has are checked out in it too, and the files the session names are copied to
 *   it. For a group with updates to review, it prints them in a few words, for the review
 *   to be split into units. Run again for an action that is begun, it prints the same again
 *   and changes nothing: whoever lost what it printed has no other way to it.
 * - `describe` records what was found out about the update of an isolated pull request:
 *   why its review held it back, or what broke with it and what was changed for that. It
 *   reads the file review.ts or decide.ts named (`investigationFile`): JSON with the parts
 *   investigation.ts names, each a list of sentences. It refuses a file it cannot read as
 *   that and says what is wrong, for whoever wrote it to correct. It can be run before
 *   `begin`, and again when the file was changed.
 * - `verify` checks that the updates of an `open` action were applied, by asking Renovate
 *   again in the worktree: an update that was applied is no longer reported. For a group it
 *   also checks that its updates were reviewed, which review.ts records, and that none the
 *   review took out was applied all the same. The changes so far become the first patch,
 *   the one that only updates. For an isolated pull request that is rebuilt, it then puts
 *   back what the pull request held besides its update.
 * - `end` saves whatever was changed after that as the second patch, the one that makes the
 *   update pass, and removes the worktree. Only an isolated pull request may have one. With
 *   `--automerge` it asks for that pull request to merge on its own, which publish.ts only
 *   grants for a dependency taken out of a group that merges on its own. An update that
 *   is newly held back, and one a `fix` session prepares, is not ended before what was
 *   found out about it is written: `end` reads the file as `describe` does when that was
 *   not run.
 * - `abandon` gives the action up and says why. That is final for the session: an action that
 *   was abandoned is not begun again.
 *
 * The two patches become two commits, so that a reviewer can read the fix apart from the
 * update it belongs to.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { detect, detectedKeys, isExactVersion } from './detect.ts';
import { INVESTIGATION_PARTS, parseInvestigation } from './investigation.ts';
import {
  actionFiles,
  addWorktree,
  errorMessage,
  findAction,
  git,
  gitRaw,
  isRecord,
  namesToReview,
  readSession,
  removeWorktree,
  rewritesDeclaration,
  run,
  updateKey,
  updateSession,
} from './shared.ts';

import type { Action, FixAction, Investigation, InvestigationKind, OpenAction, Session } from './shared.ts';

/** The identity of the commit that marks, inside the worktree only, where the update ends. */
const LOCAL_IDENTITY = ['-c', 'user.name=dependency-updater', '-c', 'user.email=dependency-updater@localhost'];

const USAGE = [
  'Usage: node work.ts begin <session directory> <action>',
  '       node work.ts describe <session directory> <action>',
  '       node work.ts verify <session directory> <action>',
  '       node work.ts end <session directory> <action> [--fix-message <message>] [--automerge]',
  '       node work.ts abandon <session directory> <action> <reason>',
].join('\n');

/** How many of the files a dependency is declared in are named for whoever splits the review into units. */
const FILES_SHOWN = 3;

/**
 * The dependencies of a group that its review has to look at, each in a few words: what
 * whoever splits the review into units goes by.
 */
const toReview = (action: OpenAction | FixAction): Record<string, unknown>[] => {
  if (action.type !== 'open') {
    return [];
  }
  return namesToReview(action).map((depName) => {
    const own = action.updates.filter((update) => update.depName === depName);
    const files = [...new Set(own.map((update) => update.packageFile))];
    return {
      depName,
      updateTypes: [...new Set(own.map((update) => update.updateType))],
      versions: [...new Set(own.map((update) => `${update.currentValue ?? ''} → ${update.newValue ?? update.newVersion ?? ''}`))],
      files: files.slice(0, FILES_SHOWN),
      ...(FILES_SHOWN < files.length ? { moreFiles: files.length - FILES_SHOWN } : {}),
      sourceUrl: own.find((update) => update.sourceUrl !== null)?.sourceUrl ?? null,
    };
  });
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
  // A submodule counts when it is at another commit, and not for what running the project left inside it.
  const entries = gitRaw(['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=dirty'], worktree).split('\0');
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

const begin = (directory: string, session: Session, action: OpenAction | FixAction): void => {
  const { worktree, begun } = actionFiles(directory, action.id);
  let extras: Record<string, unknown>;
  if (existsSync(worktree)) {
    // Asked again, it says the same again and leaves the worktree as it is. To refuse would
    // leave whoever lost the output with nothing but to abandon the action, which is final.
    const kept: unknown = existsSync(begun) ? JSON.parse(readFileSync(begun, 'utf8')) : {};
    extras = { ...(isRecord(kept) ? kept : {}), alreadyBegun: true };
  } else {
    const start = action.type === 'open' ? session.baseSha : action.head;
    if (run('git', ['cat-file', '-e', `${start}^{commit}`]).status !== 0) {
      git(['fetch', '--quiet', 'origin', action.type === 'open' ? session.baseRef : action.branch]);
    }
    extras = addWorktree(worktree, start, session.worktreeFiles);
    writeFileSync(begun, `${JSON.stringify(extras)}\n`);
  }

  const reviewed = toReview(action);
  print({
    worktree,
    // The files the worktree got from the checkout, and the files and submodules it could not get: what needs those does not run there.
    ...extras,
    action: action.id,
    type: action.type,
    ...(action.type === 'open'
      ? { kind: action.kind, branch: action.branch, title: action.title, updates: action.updates }
      : { pullRequest: action.pullRequest, branch: action.branch }),
    // The new updates of a group, which are reviewed before anything is applied: units.ts takes the units they are looked at in.
    ...(0 < reviewed.length ? { toReview: reviewed } : {}),
  });
};

/** Whether the updates of an action are applied. What is wrong is printed, for whoever applied them to correct. */
const verify = async (directory: string, session: Session, action: OpenAction): Promise<boolean> => {
  const files = actionFiles(directory, action.id);
  if (existsSync(files.patch)) {
    throw new Error(`The updates of ${action.id} were already verified. What is changed now becomes its fix.`);
  }
  if (action.review !== undefined && !action.review.done) {
    throw new Error(`The updates of ${action.id} were not reviewed. Look at them as the skill says, then record the result with review.ts, naming each dependency that is held back.`);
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

/** The kind of investigation an action is described with, or null for a group, which has none. */
const investigationKind = (action: OpenAction | FixAction): InvestigationKind | null => {
  if (action.type === 'fix') {
    return 'fix';
  }
  if (action.kind !== 'isolated') {
    return null;
  }
  return action.held === true ? 'hold' : 'fix';
};

/**
 * What was found out about the update of an action, from the file it is written to, or null
 * when the action has none and needs none. A file that cannot be read as one is refused,
 * with what is wrong in it.
 */
const readInvestigation = (session: Session, action: OpenAction | FixAction, file: string, wanted = false): Investigation | null => {
  const kind = investigationKind(action);
  if (kind === null) {
    if (wanted) {
      throw new Error(`The action ${action.id} opens the pull request of a group, which is described by the summaries of its updates and by nothing else.`);
    }
    return null;
  }
  const parts = INVESTIGATION_PARTS[kind].map((part) => `"${part.key}"${part.required ? '' : ' (may be left out)'}`).join(', ');
  const format = `JSON with these parts, each a list of sentences: ${parts}.`;
  if (!existsSync(file)) {
    if (wanted) {
      throw new Error(`${file} is not there. Write what was found out about the update into it, as ${format}`);
    }
    // What was recorded with "describe", or carried from the pull request that is rebuilt.
    if (action.investigation !== undefined) {
      return null;
    }
    // The description of a pull request that waits for a decision has to say what is to be
    // decided, and a fix what it is for.
    if (kind === 'hold' && action.type === 'open' && action.pullRequest === null) {
      throw new Error(`The update of ${action.id} is held back, and ${file} does not say why. Write there what was found, where in the repository it shows, and what a person has to decide or change, as ${format}`);
    }
    if (kind === 'fix' && session.kind === 'fix') {
      throw new Error(`${file} does not say what was wrong and what caused it. Write it there, with what was changed and how it was verified, as ${format}`);
    }
    return null;
  }
  const { investigation, problems } = parseInvestigation(readFileSync(file, 'utf8'), kind, path.basename(file));
  if (0 < problems.length) {
    throw new Error(['What was found out about the update cannot be recorded as it is written. Correct the file and run this again:', ...problems, `It is ${format}`].join('\n'));
  }
  return investigation;
};

const describe = (directory: string, session: Session, action: OpenAction | FixAction): void => {
  const investigation = readInvestigation(session, action, actionFiles(directory, action.id).investigation, true) as Investigation;
  updateSession(directory, (current) => {
    const recorded = findAction(current, action.id);
    if (recorded.type !== 'open' && recorded.type !== 'fix') {
      throw new Error(`The action ${action.id} is no longer one that is prepared.`);
    }
    recorded.investigation = investigation;
  });
  print({ described: action.id, kind: investigation.kind, parts: Object.fromEntries(Object.entries(investigation.parts).map(([key, entries]) => [key, entries.length])) });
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
  const investigation = readInvestigation(session, action, files.investigation);
  // A pull request that is rebuilt keeps the subject its changes had.
  const message = (fixMessage ?? action.fixMessage ?? '').trim();
  if (fixed && message === '') {
    throw new Error('Changes were made that are not part of the update. Name them with --fix-message, as the subject of their commit.');
  }
  const refusal = automerge ? whyNotAutomerge(session, action, fixed) : null;
  if (refusal !== null) {
    throw new Error(refusal);
  }

  if (fixed) {
    writeFileSync(files.fixPatch, stagedPatch(files.worktree));
  }
  // Recorded in the session as it is now: other actions may have ended since this command read it.
  const pendingActions = updateSession(directory, (current) => {
    const recorded = findAction(current, action.id);
    if (recorded.type !== 'open' && recorded.type !== 'fix') {
      throw new Error(`The action ${action.id} is no longer one that is prepared.`);
    }
    if (recorded.type === 'open' && recorded.kind === 'isolated') {
      recorded.automerge = automerge;
    }
    recorded.fixMessage = fixed ? message : null;
    // What a pull request that is rebuilt carried stays where nothing new is written.
    if (investigation !== null) {
      recorded.investigation = investigation;
    }
    recorded.status = 'prepared';
    return pending(current);
  });
  removeWorktree(files.worktree);

  print({ prepared: action.id, fixedFiles: changed, pendingActions });
};

const abandon = (directory: string, action: Action, reason: string): void => {
  const files = actionFiles(directory, action.id);
  removeWorktree(files.worktree);
  rmSync(files.patch, { force: true });
  rmSync(files.fixPatch, { force: true });
  rmSync(files.carried, { force: true });
  const pendingActions = updateSession(directory, (current) => {
    const recorded = findAction(current, action.id);
    recorded.status = 'failed';
    recorded.note = reason;
    return pending(current);
  });

  print({ abandoned: action.id, pendingActions });
};

const main = async (): Promise<number> => {
  try {
    const { values, positionals } = parseArgs({
      options: { 'fix-message': { type: 'string' }, 'automerge': { type: 'boolean', default: false } },
      allowPositionals: true,
    });
    const [command = '', target, id, ...rest] = positionals;
    if (!['begin', 'describe', 'verify', 'end', 'abandon'].includes(command) || target === undefined || id === undefined) {
      throw new Error(USAGE);
    }
    const directory = path.resolve(target);
    const session = readSession(directory);
    const action = findAction(session, id);

    if (command === 'abandon') {
      if (rest.length === 0) {
        throw new Error('Say why the action is abandoned.');
      }
      abandon(directory, action, rest.join(' '));
      return 0;
    }
    if (action.type !== 'open' && action.type !== 'fix') {
      throw new Error(`The action ${id} is of type "${action.type}", which needs no work.`);
    }
    if (action.status !== 'pending') {
      throw new Error(`The action ${id} is already ${action.status}${action.status === 'failed' ? ': it was abandoned, and an action is not begun again in the session it was abandoned in' : ''}.`);
    }
    if (command === 'begin') {
      begin(directory, session, action);
      return 0;
    }
    if (command === 'describe') {
      describe(directory, session, action);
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
