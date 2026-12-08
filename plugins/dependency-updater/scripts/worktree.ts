/**
 * Creates the git worktree a `fix` session reproduces a failure in: at the head of its pull
 * request, so that the working tree of the user is not touched. The worktree of an action
 * is created by work.ts instead.
 *
 * Usage: node worktree.ts <session directory>
 *        node worktree.ts <session directory> --remove
 *
 * The submodules the checkout has are checked out in the worktree too, from the checkout
 * and not from their remote: git leaves the submodules of a new worktree empty, and what
 * the project runs may need them. The files the session names, which git ignores, are
 * copied from the checkout as well. Prints JSON with the `worktree`, with `copiedFiles`
 * when there are any, and with `notCopied` and `missingSubmodules` when a file could not
 * be copied or a submodule could not be checked out.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { addWorktree, errorMessage, git, readSession, removeWorktree, run } from './shared.ts';

/** Beside the worktrees of the actions, whose names are their ids. */
const NAME = 'investigate';

const USAGE = [
  'Usage: node worktree.ts <session directory>',
  '       node worktree.ts <session directory> --remove',
].join('\n');

const main = (): number => {
  try {
    const { values, positionals } = parseArgs({ options: { remove: { type: 'boolean' } }, allowPositionals: true });
    const [target] = positionals;
    if (target === undefined) {
      throw new Error(USAGE);
    }
    const directory = path.resolve(target);
    const worktree = path.join(directory, 'worktrees', NAME);
    if (values.remove === true) {
      removeWorktree(worktree);
      return 0;
    }

    const { pullRequest, worktreeFiles } = readSession(directory);
    if (pullRequest === undefined || pullRequest === null) {
      throw new Error('The session is not about a pull request, so there is no failure of one to reproduce.');
    }
    if (existsSync(worktree)) {
      throw new Error(`The worktree is already there: ${worktree}. Go on in it, or remove it first with --remove.`);
    }
    if (run('git', ['cat-file', '-e', `${pullRequest.head}^{commit}`]).status !== 0) {
      git(['fetch', '--quiet', 'origin', pullRequest.marker.branch]);
    }
    const extras = addWorktree(worktree, pullRequest.head, worktreeFiles);
    process.stdout.write(`${JSON.stringify({ worktree, ...extras }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

process.exitCode = main();
