/**
 * Starts an `update` run: asks Renovate what can be updated on the base branch, reads the
 * pull requests this plugin has open, and works out what has to be done to bring the two
 * together. For each pull request that is to be opened or rebuilt it makes a pull request
 * directory, with the release notes of its dependencies and the units its readers take.
 * Nothing on GitHub is changed, and Claude has no part in what is decided here.
 *
 * Usage: node plan.ts [--base <branch>] [--discard]
 *        node plan.ts --show
 *
 * - `--base` names the base branch, when it is not the default branch of the repository.
 * - `--discard` starts over although the data directory holds pull requests that are ready
 *   and were not published.
 * - `--show` plans nothing: it prints the plan of the run that is in the data directory
 *   again, with how far each pull request directory is, for a run that is resumed.
 *
 * It prints JSON: the pull request directories by name, action and number of updates, and
 * what was left alone. The updates themselves are in the `pr.json` of each directory.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { detect } from './detect.ts';
import { assignUnits, cachedReader, saveNotes, writeUnits } from './notes.ts';
import { reconcile } from './reconcile.ts';
import {
  addWorktree,
  BASE_NAME,
  checkoutRoot,
  currentRepository,
  dataDirectory,
  decodeMarker,
  filesOf,
  ghJson,
  git,
  hasRun,
  inWorkflow,
  listPullRequests,
  main,
  print,
  readRun,
  removeWorktree,
  removeWorktrees,
  worktreePath,
  writePullRequest,
  writeRun,
} from './shared.ts';

import type { KnownPullRequest } from './reconcile.ts';
import type { PullRequestData } from './shared.ts';

/** How many open and closed pull requests are read. */
const OPEN_LIMIT = 500;
const CLOSED_LIMIT = 200;
/** How often, and how many milliseconds apart, the pull requests are read again while GitHub has not said whether they merge. */
const MERGEABLE_ATTEMPTS = 5;
const MERGEABLE_DELAY = 3000;
/** How long the release notes of all the pull requests of a run may take to read, in milliseconds. */
const NOTES_TIME_LIMIT = 180_000;

type ListedPullRequest = Omit<KnownPullRequest, 'marker' | 'labels'> & { body: string; labels: { name: string }[] };

const FIELDS = 'number,url,title,state,headRefName,headRefOid,isCrossRepository,mergeable,mergeStateStatus,body,labels';

/**
 * The open pull requests into the base branch, and the closed ones that carry a marker.
 * Open ones without a marker are kept too: they show that a branch name is taken.
 */
const fetchPullRequests = async (baseRef: string): Promise<KnownPullRequest[]> => {
  const listOpen = (): ListedPullRequest[] => {
    return ghJson<ListedPullRequest[]>(['pr', 'list', '--state', 'open', '--base', baseRef, '--limit', String(OPEN_LIMIT), '--json', FIELDS]);
  };
  // GitHub works out whether a branch still merges only when it is asked, and answers
  // `UNKNOWN` until it has. Right after the base branch moved, that is every pull request,
  // and a group that conflicts now would be left as it is for this run.
  let open = listOpen();
  for (let attempt = 0; attempt < MERGEABLE_ATTEMPTS && open.some((pullRequest) => pullRequest.mergeable === 'UNKNOWN'); attempt += 1) {
    await delay(MERGEABLE_DELAY);
    open = listOpen();
  }
  const closed = ghJson<ListedPullRequest[]>(['pr', 'list', '--state', 'closed', '--base', baseRef, '--limit', String(CLOSED_LIMIT), '--json', FIELDS]);
  return [...open, ...closed]
    .map(({ body, labels, ...pullRequest }) => ({ ...pullRequest, labels: labels.map((label) => label.name), marker: decodeMarker(body) }))
    .filter((pullRequest) => pullRequest.state === 'OPEN' || pullRequest.marker !== null);
};

const fetchRemoteBranches = (root: string): Set<string> => {
  const lines = git(['ls-remote', '--heads', 'origin'], root).split('\n');
  return new Set(lines.map((line) => line.split('\t')[1]?.replace('refs/heads/', '') ?? '').filter((name) => name !== ''));
};

/** A pull request directory as the plan shows it: without what only the scripts and the agents read. */
const describe = (root: string, data: PullRequestData): Record<string, unknown> => {
  const files = filesOf(root, data.name);
  return {
    name: data.name,
    action: data.action,
    kind: data.kind,
    status: data.status,
    branch: data.branch,
    pullRequest: data.pullRequest,
    updates: data.updates.length,
    dependencies: new Set(data.updates.map((update) => update.depName)).size,
    // What each reader of a group is given: the file of a unit, for the units no summary is written of yet.
    ...(data.action === 'open' && data.kind === 'group'
      ? {
          units: data.units.length,
          unread: data.units.filter((unit) => !existsSync(path.join(files.directory, unit.summaryFile))).map((unit) => path.join(files.directory, unit.file)),
        }
      : {}),
    ...(data.reason === null ? {} : { reason: data.reason }),
    // What a person closed the pull request of: these stay in the group, whatever their notes add.
    ...(data.turnedDown.length === 0 ? {} : { turnedDown: data.turnedDown }),
    ...(data.unresolved ? { unresolved: true } : {}),
    ...(data.commits.update === null ? {} : { updateCommit: data.commits.update }),
    ...(data.commits.fix === null ? {} : { fixCommit: data.commits.fix }),
    ...(data.note === null ? {} : { note: data.note }),
  };
};

const show = (root: string): number => {
  const run = readRun(root);
  if (run.kind !== 'update') {
    throw new Error(`The run in ${dataDirectory(root)} is one of the fix skill, which plan.ts did not start.`);
  }
  print({ ...run.plan, publishedBy: inWorkflow() ? 'workflow' : 'user', resumed: true, pullRequests: listPullRequests(root).map((data) => describe(root, data)) });
  return 0;
};

const plan = async (root: string, base: string | undefined, discard: boolean): Promise<number> => {
  const repository = currentRepository();
  const baseRef = base ?? repository.defaultBranch;
  git(['fetch', '--quiet', 'origin', baseRef], root);
  const baseSha = git(['rev-parse', 'FETCH_HEAD'], root);

  // A run that was started before is replaced, unless it holds work that was never published.
  const directory = dataDirectory(root);
  if (hasRun(root) && !discard) {
    const unpublished = listPullRequests(root).filter((data) => data.status === 'ready' && data.action !== 'close' && data.action !== 'rebase');
    if (0 < unpublished.length) {
      throw new Error(`${directory} holds pull requests that are ready and were not published: ${unpublished.map((data) => data.name).join(', ')}. Publish them with publish.ts, go on with that run (--show), or start over with --discard.`);
    }
  }
  rmSync(directory, { recursive: true, force: true });
  removeWorktrees(root);
  mkdirSync(directory, { recursive: true });

  // Renovate runs on the base branch as it is on the remote, in a worktree of its own: the
  // working tree may be on another branch or hold changes that are not part of it. The
  // readers search the same worktree afterwards.
  const baseWorktree = worktreePath(root, BASE_NAME);
  addWorktree(root, baseWorktree, baseSha);
  try {
    const detection = await detect(baseWorktree);
    const reconciliation = reconcile({
      branches: detection.branches,
      pullRequests: await fetchPullRequests(baseRef),
      remoteBranches: fetchRemoteBranches(root),
      baseRef,
    });

    const read = cachedReader();
    const deadline = Date.now() + NOTES_TIME_LIMIT;
    for (const data of reconciliation.pullRequests) {
      const files = filesOf(root, data.name);
      mkdirSync(files.directory, { recursive: true });
      if (data.action === 'open') {
        data.notes = await saveNotes(files.directory, data.updates, read, deadline);
        data.units = assignUnits(data.updates, data.notes);
        writeUnits(root, data, baseWorktree);
      }
      writePullRequest(root, data);
    }

    const opened = reconciliation.pullRequests.some((data) => data.action === 'open');
    const summary = {
      dataDirectory: directory,
      // Who publishes what the run prepares: a later job of the workflow, or the user.
      publishedBy: inWorkflow() ? 'workflow' : 'user',
      baseRef,
      baseSha,
      ...(opened ? { baseWorktree } : {}),
      left: reconciliation.left,
      excluded: reconciliation.excluded,
      ignored: detection.ignored,
      // Renovate reports a dependency once for each place a file declares it in.
      skipped: [...new Map(detection.skipped.map((entry) => [`${entry.packageFile}\n${entry.depName}\n${entry.reason}`, entry])).values()],
      problems: [...detection.problems, ...reconciliation.problems],
    };
    writeRun(root, {
      tool: 'dependency-updater',
      version: 2,
      kind: 'update',
      repository: repository.name,
      baseRef,
      baseSha,
      renovateVersion: detection.renovateVersion,
      pullRequest: null,
      fix: null,
      plan: summary,
    });
    if (!opened) {
      removeWorktree(root, baseWorktree);
    }
    print({ ...summary, pullRequests: reconciliation.pullRequests.map((data) => describe(root, data)) });
    return 0;
  } catch (error) {
    // Nothing of a run that did not start is left for the next one to trip over.
    removeWorktree(root, baseWorktree);
    if (existsSync(directory)) {
      rmSync(directory, { recursive: true, force: true });
    }
    throw error;
  }
};

process.exitCode = await main(() => {
  const { values } = parseArgs({ options: { base: { type: 'string' }, discard: { type: 'boolean', default: false }, show: { type: 'boolean', default: false } } });
  const root = checkoutRoot();
  return values.show ? show(root) : plan(root, values.base, values.discard);
});
