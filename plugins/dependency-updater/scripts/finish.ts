/**
 * Makes one pull request directory ready to be published, or gives it up.
 *
 * Usage: node finish.ts <name>
 *        node finish.ts <name> --abandon <reason>
 *
 * For a pull request that is opened, rebuilt or given a fix, it refuses a worktree with
 * changes that are not committed, checks what the readers and the fixer wrote (the
 * summaries, and the history in `details.json`), writes the commits out as patches, and, in
 * an `update` run, writes the page of the pull request. For a comment or a rerun it checks
 * the history, which is what the comment says. It then records whether the pull request is
 * asked to merge on its own, and the directory is `ready`.
 *
 * What is wrong is printed for whoever wrote it to correct, and the command is run again.
 * `--abandon` gives the directory up instead and says why: it is not published, and the
 * next run tries again.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { readDetails } from './details.ts';
import { renderPage } from './page.ts';
import { changedFiles, checkoutRoot, filesOf, git, gitRaw, listPullRequests, main, print, readPullRequest, readRun, removeWorktree, writePullRequest } from './shared.ts';
import { readSummaries } from './summaries.ts';
import { cut } from './text.ts';

import type { DetailsKey } from './details.ts';
import type { PullRequestData, Run } from './shared.ts';

const USAGE = 'Usage: node finish.ts <name>\n       node finish.ts <name> --abandon <reason>';

/** The parts of the history a reader of this pull request cannot decide without. */
const requiredParts = (data: PullRequestData): DetailsKey[] => {
  switch (data.action) {
    case 'open': {
      if (data.kind === 'group') {
        return [];
      }
      return ['reason', ...(data.commits.fix === null ? [] : ['changed' as const]), ...(data.unresolved || data.reason === 'decision' ? ['left' as const] : [])];
    }
    case 'push': {
      return ['changed', ...(data.unresolved ? ['left' as const] : [])];
    }
    case 'rerun': {
      return ['cause'];
    }
    case 'comment': {
      // An answer state.ts wrote itself says what it has to in its note.
      return data.note !== null && data.comment === 'reply' ? [] : ['left'];
    }
    default: {
      return [];
    }
  }
};

/** The names of the directories that are still to be prepared, for whoever goes on. */
const remaining = (root: string): string[] => {
  return listPullRequests(root).filter((data) => data.status !== 'ready' && data.status !== 'abandoned').map((data) => data.name);
};

const abandon = (root: string, data: PullRequestData, reason: string): number => {
  if (data.status === 'ready') {
    throw new Error(`The pull request directory "${data.name}" is ready already.`);
  }
  removeWorktree(root, filesOf(root, data.name).worktree);
  rmSync(filesOf(root, data.name).patches, { recursive: true, force: true });
  data.status = 'abandoned';
  data.note = cut(reason, 400);
  writePullRequest(root, data);
  print({ abandoned: data.name, reason: data.note, remaining: remaining(root) });
  return 0;
};

/** Writes the commits of a worktree out as patches, and returns what is wrong when they are not what they should be. */
const writePatches = (root: string, data: PullRequestData): string[] => {
  const files = filesOf(root, data.name);
  const { start, update, fix } = data.commits;
  if (!existsSync(files.worktree) || start === null) {
    return [`"${data.name}" has no worktree: its updates were never applied. Do that first, or give it up with --abandon.`];
  }
  const uncommitted = changedFiles(files.worktree);
  if (0 < uncommitted.length) {
    const what = data.kind === 'group'
      ? 'A group holds its updates and nothing else: undo them (git checkout -- <file>, git clean -fd), or run check.ts again when they are part of applying the updates.'
      : 'Turn them into the fix commit with fix-commit.ts, or undo them.';
    return [`The worktree of "${data.name}" holds changes that are not committed: ${uncommitted.slice(0, 20).join(', ')}. ${what}`];
  }
  const head = git(['rev-parse', 'HEAD'], files.worktree);
  if (data.action === 'open') {
    if (update === null) {
      return [`The updates of "${data.name}" are not checked. Run check.ts first.`];
    }
    if (data.kind === 'group' && (fix !== null || head !== update)) {
      return [`The group "${data.name}" holds commits besides its update commit. A group holds its updates and nothing else: put the worktree back with worktree.ts --reset and apply the updates again.`];
    }
    if (data.kind === 'individual' && data.status !== 'built') {
      return [`The work on "${data.name}" is not recorded. Run fix-commit.ts first, also when nothing had to be changed.`];
    }
  } else if (fix === null) {
    return [`"${data.name}" has no fix commit to push. Run fix-commit.ts first.`];
  }
  if (head !== (fix ?? update)) {
    return [`The worktree of "${data.name}" is at ${head}, a commit this plugin did not make. Commit nothing yourself: fix-commit.ts makes the fix commit.`];
  }

  rmSync(files.patches, { recursive: true, force: true });
  mkdirSync(files.patches, { recursive: true });
  if (data.action === 'open') {
    writeFileSync(files.updatePatch, gitRaw(['diff', '--binary', start, update as string], files.worktree));
  }
  if (fix !== null) {
    writeFileSync(files.fixPatch, gitRaw(['diff', '--binary', data.action === 'open' ? update as string : start, fix], files.worktree));
  }
  return [];
};

const finish = (root: string, session: Run, data: PullRequestData): number => {
  if (data.status === 'ready') {
    print({ ready: data.name, action: data.action, alreadyReady: true, remaining: remaining(root) });
    return 0;
  }
  if (data.status === 'abandoned') {
    throw new Error(`The pull request directory "${data.name}" was abandoned: ${data.note ?? 'no reason was given'}.`);
  }
  const files = filesOf(root, data.name);
  const problems: string[] = [];
  const warnings: string[] = [];
  const changesCode = data.action === 'open' || data.action === 'push';
  if (changesCode) {
    problems.push(...writePatches(root, data));
  }

  const summaries = readSummaries(root, data);
  if (data.action === 'open') {
    problems.push(...summaries.problems);
    if (session.kind === 'update' && 0 < summaries.missing.length) {
      warnings.push(`No summary for: ${summaries.missing.join(', ')}. The pull request says of them that their release notes were not read.`);
    }
  }
  const { details, problems: detailsProblems } = readDetails(root, data.name, requiredParts(data));
  if (data.kind === 'individual' || !changesCode) {
    problems.push(...detailsProblems);
  }
  if (0 < problems.length) {
    print({ ready: false, name: data.name, problems });
    return 1;
  }

  // Only what holds nothing but its updates is asked to merge on its own, and publish.ts checks that against the commit.
  data.automerge.wanted = data.action === 'open' && data.automerge.configured && data.commits.fix === null && !data.unresolved && data.reason !== 'decision';
  data.status = 'ready';
  // The page of a pull request an update run opens or rebuilds. A fix run writes none.
  const hasPage = session.kind === 'update' && data.action === 'open';
  if (hasPage) {
    writeFileSync(files.page, renderPage(session, data, { summaries: summaries.summaries, suggestions: summaries.suggestions, details }, new Date()));
  }
  writePullRequest(root, data);
  print({
    ready: data.name,
    action: data.action,
    kind: data.kind,
    ...(changesCode ? { fix: data.commits.fix !== null, automergeWanted: data.automerge.wanted } : {}),
    ...(hasPage ? { page: files.page } : {}),
    ...(0 < summaries.suggestions.length ? { suggestions: summaries.suggestions.length } : {}),
    ...(warnings.length === 0 ? {} : { warnings }),
    remaining: remaining(root),
  });
  return 0;
};

process.exitCode = await main(() => {
  const { values, positionals } = parseArgs({ options: { abandon: { type: 'string' } }, allowPositionals: true });
  const [name] = positionals;
  if (name === undefined || 1 < positionals.length) {
    throw new Error(USAGE);
  }
  const root = checkoutRoot();
  const session = readRun(root);
  const data = readPullRequest(root, name);
  if (values.abandon !== undefined) {
    if (values.abandon.trim() === '') {
      throw new Error('Say why the pull request is given up.');
    }
    return abandon(root, data, values.abandon);
  }
  return finish(root, session, data);
});
