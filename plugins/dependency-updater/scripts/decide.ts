/**
 * Records what a `fix` run does about its pull request, once the failure was looked into or
 * the instruction was read. What may be decided is what state.ts found possible.
 *
 * Usage: node decide.ts rerun | fix | rebuild | hand-over | reply
 *
 * - `rerun` runs the failed jobs once more: the failure has nothing to do with the updates.
 *   Only once for a commit. The comment says why, from the part `cause` of `details.json`.
 * - `fix` adds a fix commit to an individual pull request. Its worktree starts at the head
 *   of the pull request. A fix that starts from failed checks is made twice at most.
 * - `rebuild` applies the same updates again on the base branch as it is now. Not for a
 *   pull request someone else pushed to. A fix this plugin added is made again by the fixer.
 * - `hand-over` leaves a comment with what was found and gives the pull request to a
 *   person, from the part `left` of `details.json`. In a run a person asked for, it is the
 *   answer to them instead, as `reply` is.
 * - `reply` answers an instruction that is not carried out, with the reason, likewise.
 *
 * A dependency is taken out of a group with split.ts instead, which rebuilds the group.
 * A decision can be changed until the pull request directory is finished with finish.ts.
 */
import { parseArgs } from 'node:util';

import { checkoutRoot, filesOf, main, MAX_AUTO_FIXES, print, readPullRequest, readRun, writePullRequest } from './shared.ts';

const USAGE = 'Usage: node decide.ts rerun | fix | rebuild | hand-over | reply';

process.exitCode = await main(() => {
  const { positionals } = parseArgs({ allowPositionals: true });
  const [decision] = positionals;
  const root = checkoutRoot();
  const session = readRun(root);
  const { fix } = session;
  if (session.kind !== 'fix' || fix === null) {
    throw new Error('The run was not started by state.ts, so there is no pull request to decide about.');
  }
  if (decision === undefined || 1 < positionals.length) {
    throw new Error(USAGE);
  }
  const data = readPullRequest(root, fix.name);
  if (data.status === 'ready' || data.status === 'abandoned') {
    throw new Error(`The pull request directory "${fix.name}" is already ${data.status}: its decision stands.`);
  }
  const files = filesOf(root, fix.name);
  let next: string;
  switch (decision) {
    case 'rerun': {
      if (!fix.allowed.rerun) {
        throw new Error(fix.rerunDone
          ? 'The failed jobs of this commit were already run a second time. Decide "hand-over" and say what was found.'
          : 'No failed check of this pull request is a job of GitHub Actions that could be run again.');
      }
      data.action = 'rerun';
      data.comment = null;
      data.runs = [...new Set(fix.failingChecks.flatMap((check) => (check.run === null ? [] : [check.run])))];
      next = `Write why the failure has nothing to do with the updates into ${files.details}, as the part "cause", then run finish.ts ${fix.name}.`;
      break;
    }
    case 'fix': {
      if (data.kind !== 'individual') {
        throw new Error('The pull request is a group, which holds its updates and nothing else. Take the dependency that needs a change out with split.ts, and fix it in the pull request of its own.');
      }
      if (!fix.allowed.fix) {
        throw new Error(`${fix.autoFixes} fixes were already pushed to this pull request for failed checks, and ${MAX_AUTO_FIXES} is the most. Decide "hand-over" and say what was found.`);
      }
      data.action = 'push';
      data.comment = null;
      next = `The fixer works in the worktree of "${fix.name}" (worktree.ts ${fix.name}), which starts at the head of the pull request, and ends with fix-commit.ts. Then the fix is reviewed, and finish.ts ${fix.name} is run.`;
      break;
    }
    case 'rebuild': {
      if (!fix.allowed.rebuild) {
        throw new Error('The pull request is not rebuilt: someone else pushed to it, and that would be lost. Add a commit to it instead (decide "fix"), or answer the instruction (decide "reply").');
      }
      data.action = 'open';
      data.comment = null;
      data.unresolved = false;
      next = `Put the worktree of "${fix.name}" on the base commit (worktree.ts ${fix.name} --reset when it is there), apply the updates again and run check.ts. ${data.kind === 'group' ? 'Then run the scripts of the repository and finish.ts.' : 'Then fix-commit.ts, the review when there is a fix, and finish.ts.'}`;
      break;
    }
    case 'hand-over': {
      data.action = 'comment';
      // A person who asked is answered. The pull request stays what it was: it is not marked as handed over.
      data.comment = fix.instructed ? 'reply' : 'hand-over';
      next = fix.instructed
        ? `A person asked, so this is their answer. Write why it was not done and what is left to do into ${files.details}, as the parts "problem", "cause" and "left", then run finish.ts ${fix.name}.`
        : `Write what was found and what is left to do into ${files.details}, as the parts "problem", "cause" and "left", then run finish.ts ${fix.name}.`;
      break;
    }
    case 'reply': {
      if (!fix.instructed) {
        throw new Error('There is no instruction to answer. Decide "hand-over" to leave what was found for a person.');
      }
      data.action = 'comment';
      data.comment = 'reply';
      next = `Write why the instruction is not carried out into ${files.details}, as the part "left", then run finish.ts ${fix.name}.`;
      break;
    }
    default: {
      throw new Error(USAGE);
    }
  }
  if (data.action !== 'rerun') {
    data.runs = [];
  }
  writePullRequest(root, data);
  print({ decided: decision, name: fix.name, action: data.action, ...(data.comment === null ? {} : { comment: data.comment }), detailsFile: files.details, next });
  return 0;
});
