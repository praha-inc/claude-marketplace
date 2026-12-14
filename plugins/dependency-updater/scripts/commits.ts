/**
 * What the commits of a pull request may change, told from the commits themselves.
 *
 * publish.ts decides with it what may be done without a person looking: which changes to
 * files under `.github/` are pushed at all, and which pull requests merge on their own. The
 * data it publishes comes from a job that ran code of the dependencies it updates, so it is
 * not asked. check.ts and fix-commit.ts use the same rules earlier, so that whoever prepares
 * a pull request learns of a refusal while it can still be acted on.
 */
import { git, gitRaw, isLockFile } from './shared.ts';
import { changesVersionsOnly, versionsIn } from './version-change.ts';

import type { Update } from './shared.ts';
import type { Expected } from './version-change.ts';

/** The files that differ between two commits. Separated by NUL, which leaves unusual names as they are. */
export const filesBetween = (cwd: string, start: string, head: string): string[] => {
  return gitRaw(['diff', '--name-only', '-z', '--no-renames', start, head], cwd).split('\0').filter((file) => file !== '');
};

/** How one file differs between two commits, without lines of context. */
export const patchOf = (cwd: string, start: string, head: string, file: string): string => {
  return gitRaw(['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-renames', '--unified=0', start, head, '--', file], cwd);
};

/** An action or a reusable workflow that is used at a commit: `owner/repository[/path]@<commit>`. */
const USES_COMMIT = /^\s*(?:-\s*)?["']?uses["']?\s*:\s*["']?([\w.-]+\/[\w.-]+)(?:\/[^@\s"']*)?@([0-9a-f]{40})(?![0-9a-f])/i;

/** The id of a commit, wherever it stands on a line. */
const COMMIT = /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/gi;

/**
 * The commits the branches and tags of a repository on github.com point to. GitHub also
 * serves a commit that only exists in a fork under the name of the repository it was forked
 * from, so that a commit resolves there says nothing about whose it is. That a branch or a
 * tag of the repository points to it does.
 */
const refCommits = (repository: string, cache: Map<string, Set<string>>): Set<string> => {
  let commits = cache.get(repository);
  if (commits === undefined) {
    const listed = git(['ls-remote', '--heads', '--tags', `https://github.com/${repository}`]);
    commits = new Set(listed.split('\n').map((line) => line.split('\t')[0] ?? ''));
    cache.set(repository, commits);
  }
  return commits;
};

/**
 * Refuses a line that names a commit no tag or branch of an action's repository points to:
 * the version of an action is a commit, and not every commit is a release. A commit that is
 * named anywhere else than as the version of an action is refused too, because there is no
 * telling whose it is.
 */
const assertReleasedCommits = (file: string, patch: string, cache: Map<string, Set<string>>): void => {
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true;
    }
    if (!inHunk || !line.startsWith('+')) {
      continue;
    }
    const content = line.slice(1);
    const named = [...content.matchAll(COMMIT)];
    if (named.length === 0) {
      continue;
    }
    const [, repository, commit] = USES_COMMIT.exec(content) ?? [];
    if (repository === undefined || commit === undefined || 1 < named.length) {
      throw new Error(`${file} would name a commit where it cannot be told whose it is: elsewhere than as the version of an action, or more than one on a line.`);
    }
    if (!refCommits(repository, cache).has(commit.toLowerCase())) {
      throw new Error(`${file} would use ${repository} at ${commit}, which no tag or branch of that repository points to.`);
    }
  }
};

/**
 * The name and the commit of an update that pins what is used at a name that is no version:
 * an action at a branch, as `@main`. One that is used at a version is told from its versions.
 */
const pinOf = (update: Update): { name: string; digest: string } | null => {
  const name = update.currentValue ?? '';
  const digest = update.newDigest ?? '';
  const named = /^[A-Za-z_][\w./-]*$/.test(name) && !/^v\d/.test(name);
  return update.updateType === 'pinDigest' && (update.currentDigest ?? '') === '' && named && /^[0-9a-f]{40}$/.test(digest) ? { name, digest } : null;
};

/** What the updates of a file are expected to change in it: the versions each moves from, and to. */
export const expectedOf = (updates: Update[], file: string): Expected => {
  return updates.filter((update) => update.packageFile === file).map((update) => {
    const pin = pinOf(update);
    return {
      from: new Set([update.currentValue, update.currentDigest].flatMap((value) => versionsIn(value ?? ''))),
      to: new Set([update.newValue, update.newVersion, update.newDigest].flatMap((value) => versionsIn(value ?? ''))),
      ...(pin === null ? {} : { pin }),
    };
  });
};

/**
 * Refuses commits that change a file under `.github/` in more than the versions its updates
 * move. GitHub runs the workflows of a branch as soon as it is pushed, with the secrets of
 * the repository, so what a run wrote there must not get that far unread. That a line only
 * differs in something that looks like a version is not enough: an address or a condition
 * can be written that way. The version has to be one of an update of that file.
 */
export const assertWorkflowsKept = (cwd: string, start: string, head: string, updates: Update[]): void => {
  const cache = new Map<string, Set<string>>();
  for (const file of filesBetween(cwd, start, head)) {
    if (!file.startsWith('.github/')) {
      continue;
    }
    // Not a link or a submodule: what such an entry holds is a path or a commit, not lines.
    const mode = git(['--literal-pathspecs', 'ls-tree', head, '--', file], cwd).split(/\s/)[0] ?? '';
    const patch = patchOf(cwd, start, head, file);
    if (!mode.startsWith('100') || !changesVersionsOnly(patch, expectedOf(updates, file))) {
      throw new Error(`The commit changes ${file} in more than the versions its updates name. A change like that to a file under .github/ is for a person to make.`);
    }
    assertReleasedCommits(file, patch, cache);
  }
};

/**
 * Whether the commits between two points are nothing but updates: lock files, and versions
 * in the files the updates are declared in.
 */
export const onlyUpdates = (cwd: string, start: string, head: string, updates: Update[]): boolean => {
  const declared = new Set(updates.map((update) => update.packageFile));
  return filesBetween(cwd, start, head).every((file) => {
    return isLockFile(file) || (declared.has(file) && changesVersionsOnly(patchOf(cwd, start, head, file)));
  });
};

/** The lines a patch of one file, made without lines of context, removes and adds, hunk by hunk. */
const hunksOf = (patch: string): { removed: string[]; added: string[] }[] => {
  const hunks: { removed: string[]; added: string[] }[] = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      hunks.push({ removed: [], added: [] });
    } else if (line.startsWith('-')) {
      hunks.at(-1)?.removed.push(line.slice(1));
    } else if (line.startsWith('+')) {
      hunks.at(-1)?.added.push(line.slice(1));
    }
  }
  return hunks;
};

/** Whether a line names a dependency: its name, and not as a part of a longer one. */
const names = (line: string, depName: string): boolean => {
  const name = depName.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  return new RegExp(String.raw`(?<![\w.@/-])${name}(?![\w.-])`).test(line);
};

/**
 * Whether a patch of the file an update is declared in moves a version the way the update
 * says: a line that holds a version the update moves away from is replaced by one that
 * holds a version it moves to. It is how an update is found to be applied, and how one that
 * was taken out of a group is found to be applied all the same.
 *
 * Two dependencies of one file can move between the same versions, as two actions that
 * both go from `v6` to `v7` do. So a line that names the dependency of the update is its
 * move, and a line that does not is the move of another dependency the pull request keeps
 * (`kept`) when it names that one, or when it names neither and that one moves the same way.
 */
export const moves = (patch: string, update: Update, kept: Update[] = []): boolean => {
  const [expected] = expectedOf([update], update.packageFile);
  if (expected === undefined) {
    return false;
  }
  const movedBy = (wanted: Expected[number], line: string, next: string): boolean => {
    const before = versionsIn(line);
    return before.some((version) => wanted.from.has(version)) && versionsIn(next).some((version) => wanted.to.has(version) && !before.includes(version));
  };
  const others = kept.filter((other) => other.packageFile === update.packageFile && other.depName !== update.depName);
  return hunksOf(patch).some(({ removed, added }) => {
    return removed.some((line, index) => {
      const next = added[index] ?? '';
      if (!movedBy(expected, line, next)) {
        return false;
      }
      return names(line, update.depName) || !others.some((other) => {
        const [theirs] = expectedOf([other], other.packageFile);
        return names(line, other.depName) || (theirs !== undefined && movedBy(theirs, line, next));
      });
    });
  });
};

/** Whether a patch of one file adds a line that holds a version an update moves to. */
export const reaches = (patch: string, update: Update): boolean => {
  const [expected] = expectedOf([update], update.packageFile);
  return expected !== undefined && hunksOf(patch).some(({ added }) => added.some((line) => versionsIn(line).some((version) => expected.to.has(version))));
};
