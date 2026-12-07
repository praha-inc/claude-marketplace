/**
 * Creates a git worktree at a commit, for the code of the project to be run in without
 * touching the working tree of the user: the one a `fix` session reproduces a failure in.
 * The worktree of an action is created by work.ts instead.
 *
 * Usage: node worktree.ts <directory> <commit>
 *
 * The submodules the checkout has are checked out in the worktree too, from the checkout
 * and not from their remote: git leaves the submodules of a new worktree empty, and what
 * the project runs may need them. Prints JSON with the `worktree`, and with
 * `missingSubmodules` when one of them could not be checked out.
 */
import path from 'node:path';
import { parseArgs } from 'node:util';

import { addWorktree, errorMessage } from './shared.ts';

const main = (): number => {
  const { positionals } = parseArgs({ allowPositionals: true });
  const [directory, commit] = positionals;

  try {
    if (directory === undefined || commit === undefined) {
      throw new Error('Usage: node worktree.ts <directory> <commit>');
    }
    const worktree = path.resolve(directory);
    const missingSubmodules = addWorktree(worktree, commit);
    process.stdout.write(`${JSON.stringify({ worktree, ...(0 < missingSubmodules.length ? { missingSubmodules } : {}) }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

process.exitCode = main();
