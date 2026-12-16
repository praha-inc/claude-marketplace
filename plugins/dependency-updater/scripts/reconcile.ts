/**
 * Works out what an `update` run has to do, from what Renovate found on the base branch and
 * the pull requests that are on GitHub. It reads nothing itself, so that it can be given any
 * state to decide on, and Claude has no part in it.
 */
import { BASE_NAME, CLOSE_NOTES, dependencyKey, newPullRequest, slug, targetKey, updateKey } from './shared.ts';

import type { DetectedBranch } from './detect.ts';
import type { Marker, PullRequestData, Update } from './shared.ts';

export type KnownPullRequest = {
  number: number;
  url: string;
  title: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  headRefName: string;
  headRefOid: string;
  isCrossRepository: boolean;
  /** `CONFLICTING` when the branch cannot be merged into the base branch as it is. */
  mergeable: string;
  /** `BEHIND` when the base branch requires branches to be up to date and this one is not. */
  mergeStateStatus: string;
  labels: string[];
  marker: Marker | null;
};

export type Left = {
  branch: string;
  pullRequest: number | null;
  reason: string;
};

export type Reconciliation = {
  pullRequests: PullRequestData[];
  /** Branches that are left alone, and why. */
  left: Left[];
  /** Updates that are kept out of their group, and why. */
  excluded: { depName: string; newValue: string | null; reason: string }[];
  problems: string[];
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

/** A name for a pull request directory that no other one of the run has: the branch as a slug. */
export const directoryName = (branch: string, taken: Set<string>): string => {
  const base = slug(branch) || 'branch';
  let name = base === BASE_NAME ? `${base}-branch` : base;
  for (let count = 2; taken.has(name); count += 1) {
    name = `${base}-${count}`;
  }
  taken.add(name);
  return name;
};

/**
 * Works out the pull request directories.
 *
 * - An update stays out of its group while an individual pull request for that dependency
 *   and that type of update is open, whatever version it is for: the individual one does not
 *   follow new versions. It also stays out when the individual pull request for exactly that
 *   version was closed without merging, which is how a person turns an update down.
 * - Closing an individual pull request that was opened for an `improvement` turns down the
 *   rewrite it held, and not the version, which nothing was wrong with: the update goes
 *   back into its group, and the group is told not to take it out for an improvement again
 *   while it starts from the version that pull request started from.
 * - A group is left alone when someone else pushed to its branch, or when its branch
 *   belongs to something this plugin did not create as a group.
 * - A group is rebuilt when its updates changed or it conflicts with the base branch, and
 *   closed when no update is left for it.
 * - An individual pull request is never rebuilt. It is only moved onto the base branch, when
 *   it merges on its own and nobody touched it.
 */
export const reconcile = ({ branches, pullRequests, remoteBranches, baseRef }: Input): Reconciliation => {
  const result: Reconciliation = { pullRequests: [], left: [], excluded: [], problems: [] };
  const own = pullRequests.filter((pullRequest) => pullRequest.marker !== null && !pullRequest.isCrossRepository);
  const openIndividual = own.filter((pullRequest) => pullRequest.state === 'OPEN' && pullRequest.marker?.kind === 'individual');
  const closedIndividual = own.filter((pullRequest) => pullRequest.state === 'CLOSED' && pullRequest.marker?.kind === 'individual');
  const declined = closedIndividual.filter((pullRequest) => pullRequest.marker?.reason !== 'improvement');
  const rewritesDeclined = closedIndividual.filter((pullRequest) => pullRequest.marker?.reason === 'improvement');

  const numbersBy = (from: KnownPullRequest[], key: (update: Update) => string): Map<string, number> => {
    return new Map(from.flatMap((pullRequest) => (pullRequest.marker?.updates ?? []).map((update) => [key(update), pullRequest.number])));
  };
  const typeKey = (update: Update): string => `${dependencyKey(update)}|${update.updateType}`;
  const individualTypes = numbersBy(openIndividual, typeKey);
  const declinedTargets = numbersBy(declined, targetKey);
  // The notes between the same version and a newer one name the same additions again.
  const startKey = (update: Update): string => `${dependencyKey(update)}|${update.currentValue ?? ''}`;
  const declinedRewrites = numbersBy(rewritesDeclined, startKey);

  const taken = new Set<string>();
  const leave = (pullRequest: KnownPullRequest, reason: string): void => {
    result.left.push({ branch: pullRequest.headRefName, pullRequest: pullRequest.number, reason });
  };
  /** What needs no preparation: publish.ts does it as it is. */
  const existing = (pullRequest: KnownPullRequest, action: 'close' | 'rebase', note: string): void => {
    const marker = pullRequest.marker as Marker;
    result.pullRequests.push(newPullRequest({
      name: directoryName(pullRequest.headRefName, taken),
      action,
      kind: marker.kind,
      branch: pullRequest.headRefName,
      title: pullRequest.title,
      labels: pullRequest.labels,
      updates: marker.updates,
      pullRequest: pullRequest.number,
      head: pullRequest.headRefOid,
      reason: marker.reason ?? null,
      status: 'ready',
      note,
    }));
  };
  const open = (branch: DetectedBranch, updates: Update[], pullRequest: KnownPullRequest | null, note: string | null): void => {
    const turnedDown = [...new Set(updates.filter((update) => declinedRewrites.has(startKey(update))).map((update) => update.depName))];
    result.pullRequests.push(newPullRequest({
      name: directoryName(branch.branchName, taken),
      action: 'open',
      kind: 'group',
      branch: branch.branchName,
      title: branch.title,
      labels: branch.labels,
      automerge: { configured: branch.automerge, wanted: false },
      updates,
      turnedDown,
      pullRequest: pullRequest?.number ?? null,
      head: pullRequest?.headRefOid ?? null,
      note,
    }));
  };

  for (const branch of branches) {
    const updates = branch.updates.filter((update) => {
      const individualIn = individualTypes.get(typeKey(update));
      const declinedIn = declinedTargets.get(targetKey(update));
      if (individualIn !== undefined) {
        result.excluded.push({ depName: update.depName, newValue: update.newValue, reason: `in a pull request of its own, #${individualIn}` });
      } else if (declinedIn !== undefined) {
        result.excluded.push({ depName: update.depName, newValue: update.newValue, reason: `#${declinedIn} was closed without merging` });
      }
      return individualIn === undefined && declinedIn === undefined;
    });

    const onBranch = pullRequests.filter((pullRequest) => pullRequest.state === 'OPEN' && pullRequest.headRefName === branch.branchName && !pullRequest.isCrossRepository);
    const group = onBranch.find((pullRequest) => pullRequest.marker?.kind === 'group');
    const foreign = onBranch.find((pullRequest) => pullRequest.marker?.kind !== 'group');

    if (branch.branchName === baseRef) {
      result.left.push({ branch: branch.branchName, pullRequest: null, reason: 'Renovate names the base branch itself as the branch of this group.' });
    } else if (group === undefined && foreign !== undefined) {
      leave(foreign, 'The branch belongs to a pull request this plugin did not create as a group.');
      result.problems.push(`The branch ${branch.branchName} of a group belongs to #${foreign.number}, which this plugin did not create as a group, so the group is not opened.`);
    } else if (group === undefined) {
      if (0 < updates.length) {
        open(branch, updates, null, remoteBranches.has(branch.branchName) ? 'A branch of this name exists without an open pull request. It is replaced when it is published.' : null);
      }
    } else {
      const marker = group.marker as Marker;
      if (group.headRefOid !== marker.head) {
        leave(group, 'Someone else pushed to the branch, so it is no longer rebuilt.');
      } else if (updates.length === 0) {
        existing(group, 'close', CLOSE_NOTES.moved);
      } else if (!sameUpdates(marker, updates)) {
        open(branch, updates, group, 'The updates of the group have changed.');
      } else if (group.mergeable === 'CONFLICTING') {
        open(branch, updates, group, 'The branch conflicts with the base branch.');
      } else if (group.mergeStateStatus === 'BEHIND' && marker.automerge) {
        existing(group, 'rebase', 'The base branch requires branches to be up to date before merging.');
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
      existing(pullRequest, 'close', CLOSE_NOTES.gone);
    } else {
      leave(pullRequest, 'Renovate no longer has updates for this group, but someone else pushed to the branch, so it is not closed.');
    }
  }

  // An individual pull request keeps its version and its commits. One that merges on its own
  // waits for nobody, so nobody else would bring it up to date.
  for (const pullRequest of openIndividual) {
    const marker = pullRequest.marker as Marker;
    const untouched = pullRequest.headRefOid === marker.head && marker.fixed !== true;
    if (pullRequest.mergeable !== 'CONFLICTING' && pullRequest.mergeStateStatus === 'BEHIND' && marker.automerge && untouched) {
      existing(pullRequest, 'rebase', 'The base branch requires branches to be up to date before merging.');
    } else if (pullRequest.mergeable === 'CONFLICTING') {
      const closing = marker.reason === 'improvement' ? 'Closing it turns the rewrite down, and the update goes back into its group.' : 'Closing it turns that version down.';
      leave(pullRequest, `The branch conflicts with the base branch. A pull request of its own is not rebuilt on its own: comment "/deps rebuild this pull request" on it. ${closing}`);
    }
  }

  return result;
};
