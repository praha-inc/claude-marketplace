/**
 * Reads pull requests from GitHub for the scripts that decide about them, select.ts and
 * rebase.ts: one pull request with what a decision needs, how far it is behind its base
 * branch, and what an earlier run recorded on it.
 */
import { at, gaveUpMarker, gh, isRecord, listAt, MARKER_COMMENTS, MERGEABLE_ATTEMPTS, MERGEABLE_WAIT, query, refusedMarker, sleep, textAt } from './shared.ts';

import type { Mark, PullRequest } from './queue.ts';

/** What is asked of GitHub about a pull request. */
export const FIELDS = `
  id
  number
  url
  title
  state
  isDraft
  isCrossRepository
  baseRefName
  baseRef { target { oid } }
  headRefName
  headRefOid
  mergeable
  reviewDecision
  autoMergeRequest { enabledAt }
  labels(first: 100) { nodes { name } }
`;

const ONE = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) { ${FIELDS} }
    }
  }
`;

const COMMENTS = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        comments(last: ${MARKER_COMMENTS}) { nodes { body } }
      }
    }
  }
`;

const oneOf = <T extends string>(value: unknown, known: readonly T[], otherwise: T): T => {
  return known.includes(value as T) ? (value as T) : otherwise;
};

export const toPullRequest = (node: unknown): PullRequest | null => {
  if (!isRecord(node) || typeof node['number'] !== 'number' || typeof node['id'] !== 'string') {
    return null;
  }
  const review = node['reviewDecision'];
  const enabledAt = at(node, 'autoMergeRequest', 'enabledAt');
  const base = at(node, 'baseRef', 'target', 'oid');
  return {
    id: node['id'],
    number: node['number'],
    url: textAt(node, 'url'),
    title: textAt(node, 'title'),
    state: oneOf(node['state'], ['OPEN', 'CLOSED', 'MERGED'] as const, 'CLOSED'),
    isDraft: node['isDraft'] === true,
    // A pull request that does not say where its branch is counts as one of a fork, and is left alone.
    isCrossRepository: node['isCrossRepository'] !== false,
    baseRefName: textAt(node, 'baseRefName'),
    baseOid: typeof base === 'string' ? base : null,
    headRefName: textAt(node, 'headRefName'),
    headRefOid: textAt(node, 'headRefOid'),
    mergeable: oneOf(node['mergeable'], ['MERGEABLE', 'CONFLICTING', 'UNKNOWN'] as const, 'UNKNOWN'),
    reviewDecision: review === 'APPROVED' || review === 'CHANGES_REQUESTED' || review === 'REVIEW_REQUIRED' ? review : null,
    autoMergeEnabledAt: typeof enabledAt === 'string' ? enabledAt : null,
    labels: listAt(node, 'labels', 'nodes').map((label) => textAt(label, 'name')).filter((name) => name !== ''),
  };
};

/** The repository whose pull requests are read. */
export type Repository = { owner: string; name: string };

/** Reads one pull request, waiting for GitHub to say whether it conflicts. Null when it cannot be read. */
export const refresh = (repository: Repository, number: number): PullRequest | null => {
  const once = (): PullRequest | null => {
    return toPullRequest(at(query(ONE, { owner: repository.owner, name: repository.name, number }), 'repository', 'pullRequest'));
  };
  let pullRequest = once();
  // GitHub works out whether a pull request conflicts when it is asked, and answers before it knows.
  for (let attempt = 1; attempt < MERGEABLE_ATTEMPTS && pullRequest?.state === 'OPEN' && pullRequest.mergeable === 'UNKNOWN'; attempt += 1) {
    sleep(MERGEABLE_WAIT);
    pullRequest = once();
  }
  return pullRequest;
};

/** How many commits of the base a head lacks. */
export const behindBy = (repository: Repository, base: string, head: string): number => {
  const behind = Number(gh(['api', `repos/${repository.owner}/${repository.name}/compare/${base}...${head}`, '--jq', '.behind_by']));
  if (!Number.isInteger(behind)) {
    throw new TypeError(`GitHub did not say how far ${head} is behind ${base}.`);
  }
  return behind;
};

/** Whether an earlier run left that record for the head the pull request has now. */
export const recorded = (repository: Repository, pullRequest: PullRequest, mark: Mark): boolean => {
  const data = query(COMMENTS, { owner: repository.owner, name: repository.name, number: pullRequest.number });
  const marker = mark === 'gave-up' ? gaveUpMarker(pullRequest.headRefOid) : refusedMarker(pullRequest.headRefOid);
  return listAt(data, 'repository', 'pullRequest', 'comments', 'nodes').some((comment) => textAt(comment, 'body').includes(marker));
};
