/**
 * Works out what an `update` session has to do, from what Renovate found on the base
 * branch and the pull requests that are on GitHub. It reads nothing itself, so that it can
 * be given any state to decide on.
 */
import { dependencyKey, nextActionId, targetKey, updateKey } from './shared.ts';

import type { DetectedBranch } from './detect.ts';
import type { Action, Marker, Update } from './shared.ts';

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

  const nextId = (): string => nextActionId(result.actions);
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
        review: { done: false, pending: updates.map((update) => updateKey(update)) },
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
    const reviewed = marker.reviewed === true;
    if (!sameUpdates(marker, updates) || existing.mergeable === 'CONFLICTING' || !reviewed) {
      let note = 'The updates of the group were not reviewed yet.';
      if (!sameUpdates(marker, updates)) {
        note = 'The updates of the group have changed.';
      } else if (existing.mergeable === 'CONFLICTING') {
        note = 'The branch conflicts with the base branch.';
      }
      const known = new Set(reviewed ? marker.updates.map((update) => updateKey(update)) : []);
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
        pullRequest: existing.number,
        fixMessage: null,
        // With nothing new in it, there is nothing to look at.
        review: { done: pending.length === 0, pending },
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

  // An isolated pull request keeps its version. It is only rebuilt to merge again: left to
  // itself, it conflicts as soon as another update that changes the lock file is merged.
  for (const pullRequest of openIsolated) {
    const marker = pullRequest.marker as Marker;
    if (pullRequest.mergeable !== 'CONFLICTING') {
      // One that merges on its own waits for nobody, so nobody would bring it up to date.
      if (pullRequest.mergeStateStatus === 'BEHIND' && marker.automerge && pullRequest.headRefOid === marker.head) {
        result.actions.push({
          id: nextId(),
          type: 'rebase',
          status: 'prepared',
          note: 'The base branch requires branches to be up to date before merging.',
          pullRequest: pullRequest.number,
          branch: pullRequest.headRefName,
          head: pullRequest.headRefOid,
        });
      }
      continue;
    }
    if (pullRequest.headRefOid !== marker.head) {
      result.left.push({
        branch: pullRequest.headRefName,
        pullRequest: pullRequest.number,
        reason: 'The branch conflicts with the base branch, but someone else pushed to it, so the conflict is theirs to resolve.',
      });
      continue;
    }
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
    });
  }

  return result;
};
