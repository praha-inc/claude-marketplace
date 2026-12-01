/**
 * Starts an `update` session: asks Renovate what can be updated on the base branch, reads
 * the pull requests this plugin has open, and works out what has to be done to bring the
 * two together. Nothing on GitHub is changed.
 *
 * The result is written to `session.json` in the directory of the session, and a summary
 * is printed as JSON. Each `open` action in it is then prepared with work.ts, and the
 * session is published with publish.ts.
 *
 * Usage: node plan.ts [--output <directory>] [--base <branch>]
 *        node plan.ts --session <directory>
 *
 * With `--output`, the session is written to that directory and is to be published by the
 * caller, such as a later job that holds the token to write with. Without it, the session
 * goes to a new temporary directory and the skill publishes it itself.
 *
 * With `--session`, nothing is planned: the summary of the session that was started in that
 * directory is printed again. A workflow starts the session in a step of its own, before
 * Claude runs, and the skill reads the plan this way.
 *
 * What the updates change in the files under `.github/` is worked out here, with Renovate's
 * own code, and saved as a patch for each action (see replace.ts).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { detect, detectedKeys } from './detect.ts';
import { reconcile } from './reconcile.ts';
import { replacementPatch } from './replace.ts';
import {
  actionFiles,
  currentRepository,
  decodeMarker,
  errorMessage,
  ghJson,
  git,
  gitRaw,
  printSummary,
  reprintSummary,
  SESSION_DIRECTORY_PREFIX,
  setOutput,
  writeSession,
} from './shared.ts';

import type { KnownPullRequest } from './reconcile.ts';
import type { Action, OpenAction, Session } from './shared.ts';

/** How many closed pull requests are read to find isolated ones that were turned down. */
const CLOSED_LIMIT = 200;
const OPEN_LIMIT = 500;
/** How often, and how many milliseconds apart, the pull requests are read again while GitHub has not said whether they merge. */
const MERGEABLE_ATTEMPTS = 5;
const MERGEABLE_DELAY = 3000;

type ListedPullRequest = Omit<KnownPullRequest, 'marker'> & { body: string };

const FIELDS = 'number,url,state,headRefName,headRefOid,isCrossRepository,mergeable,mergeStateStatus,body';

/**
 * The open pull requests, and the closed ones that carry a marker. Open ones without a
 * marker are kept too: they show that a branch name is taken.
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
  const closed = ghJson<ListedPullRequest[]>(
    ['pr', 'list', '--state', 'closed', '--base', baseRef, '--limit', String(CLOSED_LIMIT), '--json', FIELDS],
  );
  const known = [...open, ...closed].map(({ body, ...pullRequest }) => ({ ...pullRequest, marker: decodeMarker(body) }));
  return known.filter((pullRequest) => pullRequest.state === 'OPEN' || pullRequest.marker !== null);
};

const fetchRemoteBranches = (): Set<string> => {
  const lines = git(['ls-remote', '--heads', 'origin']).split('\n');
  return new Set(lines.map((line) => line.split('\t')[1]?.replace('refs/heads/', '') ?? '').filter((name) => name !== ''));
};

/** How many actions are left for whoever prepares the session, which a workflow reads to tell whether to start Claude. */
const pendingCount = (actions: Action[]): number => {
  return actions.filter((action) => action.status === 'pending').length;
};

/**
 * Saves what an isolated pull request holds besides its update, for work.ts to put back
 * once the update is applied to the base branch again. Its first commit is the update, and
 * everything after it is the changes that make the update pass.
 */
const carryFix = (directory: string, action: OpenAction, baseSha: string): void => {
  git(['fetch', '--quiet', 'origin', `refs/heads/${action.branch}`]);
  const head = git(['rev-parse', 'FETCH_HEAD']);
  const [update, fix] = git(['rev-list', '--reverse', head, '--not', baseSha]).split('\n').filter((commit) => commit !== '');
  if (update === undefined || fix === undefined) {
    return;
  }
  const patch = gitRaw(['diff', '--binary', update, head]);
  if (patch.trim() === '') {
    return;
  }
  writeFileSync(actionFiles(directory, action.id).carried, patch);
  action.fixMessage = git(['log', '-1', '--format=%s', fix]);
};

const describe = (action: Action): Record<string, unknown> => {
  if (action.type === 'open') {
    return {
      id: action.id,
      type: action.type,
      kind: action.kind,
      branch: action.branch,
      title: action.title,
      pullRequest: action.pullRequest,
      note: action.note,
      updates: action.updates,
    };
  }
  return { ...action };
};

const main = async (): Promise<number> => {
  const { values } = parseArgs({ options: { output: { type: 'string' }, base: { type: 'string' }, session: { type: 'string' } } });
  // The directory this run created, which is its own to remove when it fails.
  let created: string | undefined;

  try {
    if (values.session !== undefined) {
      reprintSummary(path.resolve(values.session), 'update');
      return 0;
    }

    const repository = currentRepository();
    const baseRef = values.base ?? repository.defaultBranch;
    git(['fetch', '--quiet', 'origin', baseRef]);
    const baseSha = git(['rev-parse', 'FETCH_HEAD']);

    if (values.output === undefined) {
      created = mkdtempSync(path.join(tmpdir(), SESSION_DIRECTORY_PREFIX));
    }
    const directory = created ?? path.resolve(values.output ?? '');
    mkdirSync(directory, { recursive: true });

    // Renovate runs on the base branch as it is on the remote, in a worktree of its own:
    // the working tree may be on another branch or hold changes that are not part of it.
    const worktree = path.join(directory, 'worktrees', 'base');
    git(['worktree', 'add', '--detach', worktree, baseSha]);
    let detection;
    let reconciliation;
    const notApplied: string[] = [];
    try {
      detection = await detect(worktree);
      reconciliation = reconcile({
        branches: detection.branches,
        pullRequests: await fetchPullRequests(baseRef),
        remoteBranches: fetchRemoteBranches(),
        baseRef,
      });

      for (const action of reconciliation.actions) {
        if (action.type !== 'open') {
          continue;
        }
        // The directory may have held a session before, whose files are not this action's.
        const files = actionFiles(directory, action.id);
        rmSync(files.applied, { force: true });
        rmSync(files.carried, { force: true });
        if (action.kind === 'isolated') {
          carryFix(directory, action, baseSha);
        }
        const { patch, failed } = replacementPatch(worktree, detection.renovateVersion, detection.replacements, action.updates);
        if (patch !== null) {
          writeFileSync(files.applied, patch);
        }
        notApplied.push(...failed.map((reason) => `${action.id}: ${reason}`));
      }
    } finally {
      git(['worktree', 'remove', '--force', worktree]);
    }

    const session: Session = {
      tool: 'dependency-updater',
      version: 1,
      kind: 'update',
      publish: values.output === undefined ? 'skill' : 'caller',
      repository: repository.name,
      baseRef,
      baseSha,
      renovateVersion: detection.renovateVersion,
      baseline: detectedKeys(detection),
      pullRequest: null,
      actions: reconciliation.actions,
    };
    // With nothing to do, a session the skill would publish itself has no further use. One
    // for a caller is kept: the job that publishes expects to be handed a session.
    const kept = 0 < session.actions.length || session.publish === 'caller';
    if (kept) {
      writeSession(directory, session);
    } else {
      rmSync(directory, { recursive: true, force: true });
    }

    // `sessionDirectory` comes first, so that it is still there when a long output is cut off: stop-hook.ts reads it from the transcript.
    printSummary(kept ? directory : null, {
      sessionDirectory: kept ? directory : null,
      publish: session.publish,
      baseRef,
      baseSha,
      actions: reconciliation.actions.map((action) => describe(action)),
      left: reconciliation.left,
      excluded: reconciliation.excluded,
      ignored: detection.ignored,
      skipped: detection.skipped,
      problems: [...detection.problems, ...notApplied],
    });
    setOutput('pending', String(pendingCount(session.actions)));
    return 0;
  } catch (error) {
    if (created !== undefined) {
      rmSync(created, { recursive: true, force: true });
    }
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

process.exitCode = await main();
