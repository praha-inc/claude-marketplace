/**
 * Works out what an `update` session has to do, from what Renovate found on the base
 * branch and the pull requests that are on GitHub. It reads nothing itself, so that it can
 * be given any state to decide on.
 */
import { investigationOf } from './investigation.ts';
import { dependencyKey, nextActionId, targetKey, updateKey } from './shared.ts';
import { carriedSummaries } from './summaries.ts';

import type { DetectedBranch } from './detect.ts';
import type { Action, Investigation, Marker, Update } from './shared.ts';

/** What the marker of a pull request says was found out about its update, for the action that rebuilds it. */
const carriedInvestigation = (marker: Marker): { investigation?: Investigation } => {
  const investigation = investigationOf(marker.investigation);
  return investigation === null ? {} : { investigation };
};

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
 * Works out the actions.
 *
 * - An update stays out of its group while an isolated pull request for that dependency
 *   and that type of update is open, whatever version it is for: the isolated one does not
 *   follow new versions. It also stays out when the isolated pull request for exactly that
 *   version was closed without merging, which is how a person turns an update down.
 * - A group is left alone when someone else pushed to its branch, or when its branch
 *   belongs to something this plugin did not create.
 * - The updates of a group are reviewed before they are applied. Those its pull request
 *   held when it was last reviewed need no second look, and a pull request that was never
 *   reviewed is rebuilt, so that it is.
 * - An isolated pull request is rebuilt when it conflicts with the base branch, with the
 *   same updates, and left alone when someone else pushed to it.
 * - A pull request that is rebuilt keeps the summaries of its updates, for the ones that
 *   still lead to the version a summary was written for. A group that was reviewed before
 *   reviews wrote summaries has every update looked at again when it is rebuilt, once.
 */
export const reconcile = ({ branches, pullRequests, remoteBranches, baseRef }: Input): Reconciliation => {
  const result: Reconciliation = { actions: [], left: [], excluded: [] };
  const own = pullRequests.filter((pullRequest) => pullRequest.marker !== null && !pullRequest.isCrossRepository);
  const openIsolated = own.filter((pullRequest) => pullRequest.state === 'OPEN' && pullRequest.marker?.kind === 'isolated');
  const declined = own.filter((pullRequest) => pullRequest.state === 'CLOSED' && pullRequest.marker?.kind === 'isolated');

  const numbersBy = (from: KnownPullRequest[], key: (update: Update) => string): Map<string, number> => {
    return new Map(from.flatMap((pullRequest) => (pullRequest.marker?.updates ?? []).map((update) => [key(update), pullRequest.number])));
  };
  const typeKey = (update: Update): string => `${dependencyKey(update)}|${update.updateType}`;
  const isolatedTypes = numbersBy(openIsolated, typeKey);
  const declinedTargets = numbersBy(declined, targetKey);

  const nextId = (): string => nextActionId(result.actions);
  const leave = (pullRequest: KnownPullRequest, reason: string): void => {
    result.left.push({ branch: pullRequest.headRefName, pullRequest: pullRequest.number, reason });
  };
  const close = (pullRequest: KnownPullRequest, reason: string): void => {
    result.actions.push({ id: nextId(), type: 'close', status: 'prepared', note: null, pullRequest: pullRequest.number, branch: pullRequest.headRefName, reason });
  };
  const rebase = (pullRequest: KnownPullRequest): void => {
    result.actions.push({
      id: nextId(),
      type: 'rebase',
      status: 'prepared',
      note: 'The base branch requires branches to be up to date before merging.',
      pullRequest: pullRequest.number,
      branch: pullRequest.headRefName,
      head: pullRequest.headRefOid,
    });
  };
  /**
   * Builds a group. `reviewed` are the updates its pull request held when it was last
   * reviewed, which need no second look, and `summaries` is what its marker says they change.
   */
  const openGroup = (branch: DetectedBranch, updates: Update[], pullRequest: number | null, note: string | null, reviewed: Update[], summaries?: unknown): void => {
    const known = new Set(reviewed.map((update) => updateKey(update)));
    const pending = updates.map((update) => updateKey(update)).filter((key) => !known.has(key));
    result.actions.push({
      id: nextId(),
      type: 'open',
      kind: 'group',
      status: 'pending',
      note,
      branch: branch.branchName,
      title: branch.title,
      labels: branch.labels,
      automerge: branch.automerge,
      updates,
      pullRequest,
      fixMessage: null,
      // With nothing new in it, there is nothing to look at.
      review: { done: pending.length === 0, pending },
      summaries: carriedSummaries(summaries, updates),
    });
  };

  for (const branch of branches) {
    const updates = branch.updates.filter((update) => {
      const isolatedIn = isolatedTypes.get(typeKey(update));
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
    } else if (existing === undefined && foreign !== undefined) {
      leave(foreign, 'The branch belongs to a pull request this plugin did not create as a group.');
    } else if (existing === undefined) {
      if (0 < updates.length) {
        const taken = remoteBranches.has(branch.branchName);
        openGroup(branch, updates, null, taken ? 'A branch of this name exists without an open pull request. publish.ts replaces it only when this plugin pushed it.' : null, []);
      }
    } else {
      const marker = existing.marker as Marker;
      const reviewed = marker.reviewed === true;
      // What needs no second look when the group is rebuilt. A review that left no summaries is made again, for them.
      const looked = reviewed && marker.summarised === true ? marker.updates : [];
      if (existing.headRefOid !== marker.head) {
        leave(existing, 'Someone else pushed to the branch, so it is no longer rebuilt.');
      } else if (updates.length === 0) {
        close(existing, 'Every update of this group is now isolated in a pull request of its own.');
      } else if (!sameUpdates(marker, updates)) {
        openGroup(branch, updates, existing.number, 'The updates of the group have changed.', looked, marker.summaries);
      } else if (existing.mergeable === 'CONFLICTING') {
        openGroup(branch, updates, existing.number, 'The branch conflicts with the base branch.', looked, marker.summaries);
      } else if (!reviewed) {
        openGroup(branch, updates, existing.number, 'The updates of the group were not reviewed yet.', []);
      } else if (existing.mergeStateStatus === 'BEHIND' && marker.automerge) {
        rebase(existing);
      }
    }
  }

  // A group whose updates are all merged or gone is no longer among Renovate's branches.
  const detectedNames = new Set(branches.map((branch) => branch.branchName));
  for (const pullRequest of own) {
    const marker = pullRequest.marker as Marker;
    if (pullRequest.state !== 'OPEN' || marker.kind !== 'group' || detectedNames.has(pullRequest.headRefName)) {
      continue;
    }
    if (pullRequest.headRefOid === marker.head) {
      close(pullRequest, 'Renovate no longer has updates for this group.');
    } else {
      leave(pullRequest, 'Renovate no longer has updates for this group, but someone else pushed to the branch, so it is not closed.');
    }
  }

  // An isolated pull request keeps its version. It is only rebuilt to merge again: left to
  // itself, it conflicts as soon as another update that changes the lock file is merged.
  for (const pullRequest of openIsolated) {
    const marker = pullRequest.marker as Marker;
    const untouched = pullRequest.headRefOid === marker.head;
    if (pullRequest.mergeable !== 'CONFLICTING') {
      // One that merges on its own waits for nobody, so nobody would bring it up to date.
      if (pullRequest.mergeStateStatus === 'BEHIND' && marker.automerge && untouched) {
        rebase(pullRequest);
      }
    } else if (untouched) {
      result.actions.push({
        id: nextId(),
        type: 'open',
        kind: 'isolated',
        status: 'pending',
        note: 'The branch conflicts with the base branch. What it holds besides its update is put back unchanged.',
        branch: pullRequest.headRefName,
        title: marker.title,
        labels: marker.labels,
        automerge: false,
        updates: marker.updates,
        pullRequest: pullRequest.number,
        fixMessage: null,
        ...(marker.held === true ? { held: true } : {}),
        ...(marker.held === true && marker.needsFix === true ? { needsFix: true } : {}),
        summaries: carriedSummaries(marker.summaries, marker.updates),
        // What was found out about the update is as true of the branch that is rebuilt.
        ...carriedInvestigation(marker),
      });
    } else {
      leave(pullRequest, 'The branch conflicts with the base branch, but someone else pushed to it, so the conflict is theirs to resolve.');
    }
  }

  return result;
};
