/**
 * Checks that the updates of a pull request directory are applied in its worktree, and
 * turns what was changed there into the update commit: the one that holds the versions and
 * the lock files and nothing else. Whatever is changed after it is the fix of an individual
 * pull request.
 *
 * Usage: node check.ts <name>
 *
 * It refuses, and says what is wrong for whoever applied the updates to correct, when:
 *
 * - a file is changed that is neither a lock file nor one an update is declared in,
 * - a file an update is declared in does not move to the version of that update,
 * - an update that was taken out of the group is applied all the same,
 * - a file under `.github/` is changed in more than the versions its updates name, which
 *   publish.ts would never push.
 *
 * It can be run again: the update commit is then made anew from what the worktree holds,
 * which is how a group is checked again after a dependency was taken out of it. It prints
 * JSON, with the commit when the check passed.
 */
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { assertWorkflowsKept, filesBetween, moves, patchOf, reaches } from './commits.ts';
import { checkoutRoot, errorMessage, filesOf, git, isLockFile, LOCAL_IDENTITY, main, print, readPullRequest, readRun, rewritesDeclaration, writePullRequest } from './shared.ts';
import { changesVersionsOnly } from './version-change.ts';

process.exitCode = await main(() => {
  const { positionals } = parseArgs({ allowPositionals: true });
  const [name] = positionals;
  if (name === undefined || 1 < positionals.length) {
    throw new Error('Usage: node check.ts <name>');
  }
  const root = checkoutRoot();
  const data = readPullRequest(root, name);
  const { worktree } = filesOf(root, name);
  const { start } = data.commits;
  if (data.action !== 'open') {
    throw new Error(`The pull request directory "${name}" is one to ${data.action}: it has no updates to apply.`);
  }
  if (!existsSync(worktree) || start === null) {
    throw new Error(`The pull request directory "${name}" has no worktree. Create it with worktree.ts first.`);
  }
  if (start !== readRun(root).baseSha) {
    throw new Error(`The worktree of "${name}" started at ${start}, and the pull request is built on the base commit of the run. Put it there with worktree.ts --reset.`);
  }
  if (data.commits.fix !== null) {
    throw new Error(`"${name}" already has a fix commit, which is made of what was changed after the update commit. To apply the updates again, put the worktree back with worktree.ts --reset.`);
  }
  const head = git(['rev-parse', 'HEAD'], worktree);
  if (head !== start && head !== data.commits.update) {
    throw new Error(`The worktree of "${name}" is at ${head}, a commit this plugin did not make. Put it back with worktree.ts --reset.`);
  }

  // Made anew from everything the worktree holds, so that it can be checked again.
  git(['reset', '--quiet', '--soft', start], worktree);
  git(['add', '--all'], worktree);
  const tree = git(['write-tree'], worktree);
  const changed = filesBetween(worktree, start, tree);
  const declared = new Set(data.updates.map((update) => update.packageFile));
  const problems: string[] = [];
  const warnings: string[] = [];

  if (changed.length === 0) {
    problems.push('Nothing is changed in the worktree.');
  }
  for (const file of changed.filter((candidate) => !isLockFile(candidate) && !declared.has(candidate))) {
    problems.push(`${file} is changed, and no update of this pull request is declared in it. The update commit holds versions and lock files only: undo the change (git checkout ${start} -- <file>, or remove a new file).${data.kind === 'individual' ? ' A change the update needs is made after this check, as its fix.' : ''}`);
  }
  for (const update of data.updates.filter((candidate) => rewritesDeclaration(candidate))) {
    const to = update.newValue ?? update.newDigest ?? '';
    if (!changed.includes(update.packageFile)) {
      problems.push(`${update.packageFile} is not changed, but ${update.depName} is declared there and goes to ${to}.`);
    } else if (!reaches(patchOf(worktree, start, tree, update.packageFile), update)) {
      problems.push(`${update.packageFile} is changed, but no line of it moves to ${to}, which ${update.depName} goes to.`);
    }
  }
  if (0 < data.updates.length && data.updates.every((update) => !rewritesDeclaration(update)) && !changed.some((file) => isLockFile(file))) {
    problems.push('The updates of this pull request move locked versions only, and no lock file is changed.');
  }
  // What was taken out of the group goes into a pull request of its own, and must not be applied here as well.
  const kept = new Set(data.updates.map((update) => `${update.packageFile}|${update.currentValue ?? ''}|${update.newValue ?? ''}|${update.newDigest ?? ''}`));
  for (const update of data.withheld) {
    const sameMove = kept.has(`${update.packageFile}|${update.currentValue ?? ''}|${update.newValue ?? ''}|${update.newDigest ?? ''}`);
    if (!sameMove && changed.includes(update.packageFile) && moves(patchOf(worktree, start, tree, update.packageFile), update)) {
      problems.push(`${update.depName} in ${update.packageFile} was taken out of this pull request, but is updated here all the same. Set its declaration back to ${update.currentValue ?? update.currentDigest ?? 'what it was'}, and update the lock file again.`);
    }
  }
  for (const file of changed.filter((candidate) => declared.has(candidate) && !isLockFile(candidate) && !candidate.startsWith('.github/'))) {
    if (!changesVersionsOnly(patchOf(worktree, start, tree, file))) {
      warnings.push(`${file} is changed in more than versions, so the pull request will not merge on its own.`);
    }
  }
  if (0 < problems.length) {
    print({ checked: false, name, problems, changedFiles: changed });
    return 1;
  }

  // Hooks are skipped: the commit never leaves the worktree, and publish.ts makes the one that is pushed.
  git([...LOCAL_IDENTITY, 'commit', '--quiet', '--no-verify', '--message', data.title], worktree);
  const commit = git(['rev-parse', 'HEAD'], worktree);
  try {
    assertWorkflowsKept(worktree, start, commit, data.updates);
  } catch (error) {
    git(['reset', '--quiet', '--soft', start], worktree);
    print({
      checked: false,
      name,
      problems: [`${errorMessage(error)} Change nothing there but the version and the digest an update names. When an update cannot be applied that way, this pull request cannot be published with it: take the dependency out of the group, or give the pull request up with finish.ts --abandon.`],
      changedFiles: changed,
    });
    return 1;
  }

  data.commits = { start, update: commit, fix: null };
  writePullRequest(root, data);
  print({
    checked: true,
    name,
    updateCommit: commit,
    changedFiles: changed,
    updates: data.updates.length,
    ...(warnings.length === 0 ? {} : { warnings }),
  });
  return 0;
});
