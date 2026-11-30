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
 *
 * With `--output`, the session is written to that directory and is to be published by the
 * caller, such as a later job that holds the token to write with. Without it, the session
 * goes to a new temporary directory and the skill publishes it itself.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { detect, detectedKeys } from './detect.ts';
import {
  currentRepository,
  decodeMarker,
  dependencyKey,
  errorMessage,
  ghJson,
  git,
  isMain,
  SESSION_DIRECTORY_PREFIX,
  targetKey,
  updateKey,
  writeSession,
} from './shared.ts';

import type { DetectedBranch, Detection } from './detect.ts';
import type { Action, Marker, Session, Update } from './shared.ts';

/** How many closed pull requests are read to find isolated ones that were turned down. */
const CLOSED_LIMIT = 200;
const OPEN_LIMIT = 500;

export type KnownPullRequest = {
  number: number;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  headRefName: string;
  headRefOid: string;
  isCrossRepository: boolean;
  /** `CONFLICTING` when the branch cannot be merged into the base branch as it is. */
  mergeable: string;
  /** `BEHIND` when the base branch requires branches to be up to date and this one is not. */
  mergeStateStatus: string;
  marker: Marker | null;
};

export type Left = {
  branch: string;
  pullRequest: number | null;
  reason: string;
};

export type Reconciliation = {
  actions: Action[];
  /** Branches that need something done and are left alone, and why. */
  left: Left[];
  /** Updates that are kept out of their group because they are isolated, and where. */
  excluded: { depName: string; newValue: string | null; reason: string }[];
};

type Input = {
  branches: DetectedBranch[];
  pullRequests: KnownPullRequest[];
  /** The names of the branches of the remote, to tell a new name from a taken one. */
  remoteBranches: Set<string>;
  baseRef: string;
};

const sameUpdates = (marker: Marker, updates: Update[]): boolean => {
  const wanted = new Set(updates.map((update) => updateKey(update)));
  const held = new Set(marker.updates.map((update) => updateKey(update)));
  return wanted.size === held.size && [...wanted].every((key) => held.has(key));
};

/**
 * Works out the actions, from what Renovate found and what is on GitHub. It reads nothing
 * itself, so that it can be given any state to decide on.
 *
 * - An update stays out of its group while an isolated pull request for that dependency
 *   and that type of update is open, whatever version it is for: the isolated one does not
 *   follow new versions. It also stays out when the isolated pull request for exactly that
 *   version was closed without merging, which is how a person turns an update down.
 * - A group is left alone when someone else pushed to its branch, or when its branch
 *   belongs to something this plugin did not create.
 */
export const reconcile = ({ branches, pullRequests, remoteBranches, baseRef }: Input): Reconciliation => {
  const result: Reconciliation = { actions: [], left: [], excluded: [] };
  const own = pullRequests.filter((pullRequest) => pullRequest.marker !== null && !pullRequest.isCrossRepository);
  const openIsolated = own.filter((pullRequest) => pullRequest.state === 'OPEN' && pullRequest.marker?.kind === 'isolated');
  const declined = own.filter((pullRequest) => pullRequest.state === 'CLOSED' && pullRequest.marker?.kind === 'isolated');

  const isolatedTypes = new Map<string, number>();
  for (const pullRequest of openIsolated) {
    for (const update of pullRequest.marker?.updates ?? []) {
      isolatedTypes.set(`${dependencyKey(update)}|${update.updateType}`, pullRequest.number);
    }
  }
  const declinedTargets = new Map<string, number>();
  for (const pullRequest of declined) {
    for (const update of pullRequest.marker?.updates ?? []) {
      declinedTargets.set(targetKey(update), pullRequest.number);
    }
  }

  const nextId = (): string => `a${result.actions.length + 1}`;
  const detectedNames = new Set(branches.map((branch) => branch.branchName));

  for (const branch of branches) {
    const updates = branch.updates.filter((update) => {
      const isolatedIn = isolatedTypes.get(`${dependencyKey(update)}|${update.updateType}`);
      const declinedIn = declinedTargets.get(targetKey(update));
      if (isolatedIn !== undefined) {
        result.excluded.push({ depName: update.depName, newValue: update.newValue, reason: `isolated in #${isolatedIn}` });
      } else if (declinedIn !== undefined) {
        result.excluded.push({ depName: update.depName, newValue: update.newValue, reason: `#${declinedIn} was closed without merging` });
      }
      return isolatedIn === undefined && declinedIn === undefined;
    });

    const onBranch = pullRequests.filter((pullRequest) => pullRequest.state === 'OPEN' && pullRequest.headRefName === branch.branchName);
    const existing = onBranch.find((pullRequest) => pullRequest.marker?.kind === 'group');
    const foreign = onBranch.find((pullRequest) => pullRequest.marker?.kind !== 'group');

    if (branch.branchName === baseRef) {
      result.left.push({ branch: branch.branchName, pullRequest: null, reason: 'Renovate names the base branch itself as the branch of this group.' });
      continue;
    }
    if (existing === undefined && foreign !== undefined) {
      result.left.push({
        branch: branch.branchName,
        pullRequest: foreign.number,
        reason: 'The branch belongs to a pull request this plugin did not create as a group.',
      });
      continue;
    }

    if (existing === undefined) {
      if (updates.length === 0) {
        continue;
      }
      result.actions.push({
        id: nextId(),
        type: 'open',
        kind: 'group',
        status: 'pending',
        note: remoteBranches.has(branch.branchName)
          ? 'A branch of this name exists without an open pull request. publish.ts replaces it only when this plugin pushed it.'
          : null,
        branch: branch.branchName,
        title: branch.title,
        labels: branch.labels,
        automerge: branch.automerge,
        updates,
        pullRequest: null,
        fixMessage: null,
      });
      continue;
    }

    const marker = existing.marker as Marker;
    if (existing.headRefOid !== marker.head) {
      result.left.push({
        branch: branch.branchName,
        pullRequest: existing.number,
        reason: 'Someone else pushed to the branch, so it is no longer rebuilt.',
      });
      continue;
    }
    if (updates.length === 0) {
      result.actions.push({
        id: nextId(),
        type: 'close',
        status: 'prepared',
        note: null,
        pullRequest: existing.number,
        branch: branch.branchName,
        reason: 'Every update of this group is now isolated in a pull request of its own.',
      });
      continue;
    }
    if (!sameUpdates(marker, updates) || existing.mergeable === 'CONFLICTING') {
      result.actions.push({
        id: nextId(),
        type: 'open',
        kind: 'group',
        status: 'pending',
        note: sameUpdates(marker, updates) ? 'The branch conflicts with the base branch.' : 'The updates of the group have changed.',
        branch: branch.branchName,
        title: branch.title,
        labels: branch.labels,
        automerge: branch.automerge,
        updates,
        pullRequest: existing.number,
        fixMessage: null,
      });
      continue;
    }
    if (existing.mergeStateStatus === 'BEHIND' && marker.automerge) {
      result.actions.push({
        id: nextId(),
        type: 'rebase',
        status: 'prepared',
        note: 'The base branch requires branches to be up to date before merging.',
        pullRequest: existing.number,
        branch: branch.branchName,
        head: existing.headRefOid,
      });
    }
  }

  // A group whose updates are all merged or gone is no longer among Renovate's branches.
  for (const pullRequest of own) {
    const marker = pullRequest.marker as Marker;
    if (pullRequest.state !== 'OPEN' || marker.kind !== 'group' || detectedNames.has(pullRequest.headRefName)) {
      continue;
    }
    if (pullRequest.headRefOid !== marker.head) {
      result.left.push({
        branch: pullRequest.headRefName,
        pullRequest: pullRequest.number,
        reason: 'Renovate no longer has updates for this group, but someone else pushed to the branch, so it is not closed.',
      });
      continue;
    }
    result.actions.push({
      id: nextId(),
      type: 'close',
      status: 'prepared',
      note: null,
      pullRequest: pullRequest.number,
      branch: pullRequest.headRefName,
      reason: 'Renovate no longer has updates for this group.',
    });
  }

  return result;
};

type ListedPullRequest = Omit<KnownPullRequest, 'marker'> & { body: string };

const FIELDS = 'number,url,state,headRefName,headRefOid,isCrossRepository,mergeable,mergeStateStatus,body';

/**
 * The open pull requests, and the closed ones that carry a marker. Open ones without a
 * marker are kept too: they show that a branch name is taken.
 */
const fetchPullRequests = (baseRef: string): KnownPullRequest[] => {
  const open = ghJson<ListedPullRequest[]>(
    ['pr', 'list', '--state', 'open', '--base', baseRef, '--limit', String(OPEN_LIMIT), '--json', FIELDS],
  );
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

/**
 * Runs Renovate on the base branch as it is on the remote, in a worktree of its own: the
 * working tree may be on another branch or hold changes that are not part of it.
 */
const detectOnBase = async (directory: string, baseSha: string): Promise<Detection> => {
  const worktree = path.join(directory, 'worktrees', 'base');
  git(['worktree', 'add', '--detach', worktree, baseSha]);
  try {
    return await detect(worktree);
  } finally {
    git(['worktree', 'remove', '--force', worktree]);
  }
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
  const { values } = parseArgs({ options: { output: { type: 'string' }, base: { type: 'string' } } });

  try {
    const repository = currentRepository();
    const baseRef = values.base ?? repository.defaultBranch;
    git(['fetch', '--quiet', 'origin', baseRef]);
    const baseSha = git(['rev-parse', 'FETCH_HEAD']);

    const directory = values.output === undefined
      ? mkdtempSync(path.join(tmpdir(), SESSION_DIRECTORY_PREFIX))
      : path.resolve(values.output);
    mkdirSync(directory, { recursive: true });

    const detection = await detectOnBase(directory, baseSha);
    const reconciliation = reconcile({
      branches: detection.branches,
      pullRequests: fetchPullRequests(baseRef),
      remoteBranches: fetchRemoteBranches(),
      baseRef,
    });

    const session: Session = {
      tool: 'dependency-updater',
      version: 1,
      kind: 'update',
      publish: values.output === undefined ? 'skill' : 'caller',
      repository: repository.name,
      baseRef,
      baseSha,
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

    // First, so that it is still there when a long output is cut off: stop-hook.ts reads it from the transcript.
    process.stdout.write(`${JSON.stringify({
      sessionDirectory: kept ? directory : null,
      publish: session.publish,
      baseRef,
      baseSha,
      actions: reconciliation.actions.map((action) => describe(action)),
      left: reconciliation.left,
      excluded: reconciliation.excluded,
      ignored: detection.ignored,
      skipped: detection.skipped,
      problems: detection.problems,
    }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

if (isMain(import.meta.filename)) {
  process.exitCode = await main();
}
