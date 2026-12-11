/**
 * Creates the git worktree the work of one pull request directory is done in, so that the
 * working tree of the user is never touched.
 *
 * Usage: node worktree.ts <name> [--copy <file>]... [--reset]
 *        node worktree.ts base
 *
 * - A pull request that is opened or rebuilt (`open`) starts at the base commit of the run.
 *   One that gets a fix (`push`) starts at the head of its pull request, and so does the
 *   pull request a fix run is about, as long as nothing else is decided for it.
 * - `base` names the worktree at the base commit itself, which the readers search and a
 *   failure is compared with. It is created when it is not there.
 * - `--copy` names a file that git ignores and the scripts of the project read, such as an
 *   `.env`, as a path from the root of the repository. The worktree gets a copy of it from
 *   the checkout, because a new worktree only holds what is committed. It can be given more
 *   than once, and the environment variable DEPENDENCY_UPDATER_COPY names more, one on a
 *   line. The code of the updated dependencies runs next to the copy: never name a file
 *   that holds a secret.
 * - `--reset` puts a worktree that is there back to where it started, and forgets its
 *   commits. What git ignores, such as installed dependencies, stays.
 *
 * Run again for a worktree that is there, it prints the same and changes nothing. The
 * submodules the checkout has are checked out in the worktree too, from the checkout and not
 * from their remote. It prints JSON with the `worktree` and the commit it started at.
 */
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { addWorktree, BASE_NAME, checkoutRoot, filesOf, git, main, pathWithin, print, readPullRequest, readRun, run, worktreePath, writePullRequest } from './shared.ts';

const USAGE = 'Usage: node worktree.ts <name> [--copy <file>]... [--reset]\n       node worktree.ts base';

/** The files to copy: the ones the command names, and the ones the environment names. */
const filesToCopy = (named: string[]): string[] => {
  const fromEnvironment = (process.env['DEPENDENCY_UPDATER_COPY'] ?? '').split(/[\r\n]+/).map((file) => file.trim()).filter((file) => file !== '');
  return [...new Set([...named, ...fromEnvironment].map((file) => {
    const within = pathWithin(file);
    if (within === null) {
      throw new Error(`A file to copy is a path from the root of the repository that stays inside it, and "${file}" is not one.`);
    }
    return within;
  }))];
};

const ensureCommit = (root: string, commit: string, ref: string): void => {
  if (run('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: root }).status !== 0) {
    git(['fetch', '--quiet', 'origin', ref], root);
  }
};

process.exitCode = await main(() => {
  const { values, positionals } = parseArgs({
    options: { copy: { type: 'string', multiple: true }, reset: { type: 'boolean', default: false } },
    allowPositionals: true,
  });
  const [name] = positionals;
  if (name === undefined || 1 < positionals.length) {
    throw new Error(USAGE);
  }
  const root = checkoutRoot();
  const session = readRun(root);
  const copy = filesToCopy(values.copy ?? []);

  if (name === BASE_NAME) {
    const worktree = worktreePath(root, BASE_NAME);
    if (existsSync(worktree)) {
      print({ worktree, start: session.baseSha, alreadyThere: true });
      return 0;
    }
    ensureCommit(root, session.baseSha, session.baseRef);
    print({ worktree, start: session.baseSha, ...addWorktree(root, worktree, session.baseSha, copy) });
    return 0;
  }

  const data = readPullRequest(root, name);
  // The pull request a fix run is about gets one whatever is decided for it: its failure is reproduced there first.
  if (data.action !== 'open' && data.action !== 'push' && session.fix?.name !== name) {
    throw new Error(`The pull request directory "${name}" is one to ${data.action}, which needs no worktree.`);
  }
  if (data.status === 'ready' || data.status === 'abandoned') {
    throw new Error(`The pull request directory "${name}" is already ${data.status}.`);
  }
  const { worktree } = filesOf(root, name);
  const start = data.action === 'open' ? session.baseSha : data.head;
  if (start === null) {
    throw new Error(`The pull request directory "${name}" names no commit of its pull request to start at.`);
  }

  if (existsSync(worktree)) {
    if (!values.reset && data.commits.start !== null && data.commits.start !== start) {
      throw new Error(`The worktree of "${name}" started at ${data.commits.start}, and the pull request is now built on ${start}. Put it there with --reset.`);
    }
    if (values.reset) {
      git(['reset', '--quiet', '--hard', start], worktree);
      git(['clean', '--quiet', '-fd'], worktree);
      data.commits = { start, update: null, fix: null };
      data.fixSubject = null;
      writePullRequest(root, data);
    }
    print({ worktree, start, ...(values.reset ? { reset: true } : { alreadyThere: true }), commits: data.commits });
    return 0;
  }
  ensureCommit(root, start, data.action === 'open' ? session.baseRef : data.branch);
  const extras = addWorktree(root, worktree, start, copy);
  data.commits = { start, update: null, fix: null };
  writePullRequest(root, data);
  print({ worktree, start, ...extras });
  return 0;
});
