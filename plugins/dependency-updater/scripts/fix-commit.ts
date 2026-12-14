/**
 * Turns what was changed in the worktree of an individual pull request, after its update
 * commit, into the fix commit: the changes that make the update pass. The two commits stay
 * apart, so that a reviewer reads the fix without the lock file.
 *
 * Usage: node fix-commit.ts <name> [--subject <subject>] [--unresolved]
 *
 * - `--subject` is the subject of the commit, written the way the commits of the repository
 *   are. It is required when anything was changed.
 * - `--unresolved` records that the scripts of the repository still do not pass. The pull
 *   request is opened all the same, and says so.
 *
 * Run again, it makes the commit anew from everything that was changed since the update
 * commit, which is how the findings of a review are added. With nothing changed there is no
 * fix commit. Either way the pull request directory is `built` afterwards, and waits for the
 * review and for finish.ts. A group is refused: it holds its updates and nothing else.
 *
 * It prints JSON, with the range of commits a review looks at.
 */
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { assertWorkflowsKept, filesBetween } from './commits.ts';
import { checkoutRoot, errorMessage, filesOf, git, LOCAL_IDENTITY, main, print, readPullRequest, withSemanticPrefix, writePullRequest } from './shared.ts';
import { cut } from './text.ts';

/** How long the subject of a commit may be, in characters. */
const SUBJECT_LIMIT = 120;

process.exitCode = await main(() => {
  const { values, positionals } = parseArgs({
    options: { subject: { type: 'string' }, unresolved: { type: 'boolean', default: false } },
    allowPositionals: true,
  });
  const [name] = positionals;
  if (name === undefined || 1 < positionals.length) {
    throw new Error('Usage: node fix-commit.ts <name> [--subject <subject>] [--unresolved]');
  }
  const root = checkoutRoot();
  const data = readPullRequest(root, name);
  const { worktree } = filesOf(root, name);
  if (data.kind !== 'individual') {
    throw new Error(`"${name}" is a group, which holds its updates and nothing else. Changes that make an update pass belong to a pull request of its own: take the dependency out with split.ts.`);
  }
  if (data.action !== 'open' && data.action !== 'push') {
    throw new Error(`The pull request directory "${name}" is one to ${data.action}: it takes no fix.`);
  }
  if (!existsSync(worktree) || data.commits.start === null) {
    throw new Error(`The pull request directory "${name}" has no worktree. Create it with worktree.ts first.`);
  }
  // A fix follows the update commit of a pull request that is opened, and the head of one that exists.
  const base = data.action === 'open' ? data.commits.update : data.commits.start;
  if (base === null) {
    throw new Error(`The updates of "${name}" are not checked. Apply them and run check.ts first.`);
  }
  const head = git(['rev-parse', 'HEAD'], worktree);
  if (head !== base && head !== data.commits.fix) {
    throw new Error(`The worktree of "${name}" is at ${head}, a commit this plugin did not make. Commit nothing yourself: leave the changes in the worktree for this command.`);
  }

  git(['reset', '--quiet', '--soft', base], worktree);
  git(['add', '--all'], worktree);
  const changed = filesBetween(worktree, base, git(['write-tree'], worktree));
  let fix: string | null = null;
  let subject: string | null = null;
  if (changed.length === 0) {
    if (data.action === 'push') {
      throw new Error(`Nothing is changed in ${worktree}. When there is nothing to fix, decide something else with decide.ts, or give up with finish.ts --abandon.`);
    }
  } else {
    subject = cut(values.subject ?? '', SUBJECT_LIMIT);
    if (subject === '') {
      throw new Error('Changes were made that are not part of the update. Name them with --subject, as the subject of their commit.');
    }
    git([...LOCAL_IDENTITY, 'commit', '--quiet', '--no-verify', '--message', withSemanticPrefix(subject, data.title)], worktree);
    fix = git(['rev-parse', 'HEAD'], worktree);
    try {
      // A fix changes nothing under .github/ that the update did not: the versions are the same ones.
      assertWorkflowsKept(worktree, base, fix, data.updates);
    } catch (error) {
      git(['reset', '--quiet', '--mixed', base], worktree);
      throw new Error(`${errorMessage(error)} Undo that change: this plugin never pushes it.`, { cause: error });
    }
  }

  data.commits = { ...data.commits, fix };
  data.fixSubject = subject;
  data.unresolved = values.unresolved;
  data.status = 'built';
  writePullRequest(root, data);
  print({
    built: name,
    worktree,
    updateCommit: base,
    fixCommit: fix,
    changedFiles: changed,
    unresolved: data.unresolved,
    // What a review of the fix is given: the fix without the update and its lock file.
    ...(fix === null ? {} : { reviewRange: `${base}..${fix}` }),
  });
  return 0;
});
