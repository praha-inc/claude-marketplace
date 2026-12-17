/**
 * Moves the pull requests of a repository on: the ones that carry the label that asks for a
 * rebase, and the oldest one that waits to merge into the default branch. It is what
 * `actions/next` runs. queue.ts decides, and this script asks GitHub and does what was
 * decided.
 *
 * Usage: node next.ts [--label <name>] [--resolve-conflicts] [--dry-run]
 *
 * The environment holds the tokens, so that neither is part of a command:
 *
 * - `GH_TOKEN`: the token of the job, which only reads.
 * - `APP_TOKEN`: a token of the GitHub App, which rebases the branches, comments and removes
 *   the label. A branch the token of the job updated would not have its checks run.
 * - `GITHUB_REPOSITORY`: the repository, as `owner/name`.
 *
 * A rebase is asked of GitHub, which does it on its side: nothing is checked out, and no
 * code of the repository runs. The step gets the outputs `result`, `pull-request`,
 * `conflict`, `conflict-head` and `conflict-base`.
 */
import { parseArgs } from 'node:util';

import { decide, summaryOf } from './queue.ts';
import { addSummary, at, gaveUpMarker, gh, graphql, isRecord, listAt, main, MARKER_COMMENTS, MAX_PULL_REQUESTS, MERGEABLE_ATTEMPTS, MERGEABLE_WAIT, print, query, repositoryOf, setOutput, sleep, textAt, warning } from './shared.ts';

import type { Api, Options, PullRequest } from './queue.ts';

const FIELDS = `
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

const LIST = `
  query($owner: String!, $name: String!, $after: String) {
    repository(owner: $owner, name: $name) {
      defaultBranchRef { name }
      pullRequests(states: OPEN, first: 100, after: $after, orderBy: { field: CREATED_AT, direction: ASC }) {
        pageInfo { hasNextPage endCursor }
        nodes { ${FIELDS} }
      }
    }
  }
`;

const ONE = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) { ${FIELDS} }
    }
  }
`;

/** The checks of the head of a pull request. `required` is left out of the query when the token may not ask for it. */
const checksQuery = (required: boolean): string => `
  query($owner: String!, $name: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                contexts(first: 100, after: $after) {
                  pageInfo { hasNextPage endCursor }
                  nodes {
                    __typename
                    ... on CheckRun { name conclusion ${required ? 'isRequired(pullRequestNumber: $number)' : ''} }
                    ... on StatusContext { context state ${required ? 'isRequired(pullRequestNumber: $number)' : ''} }
                  }
                }
              }
            }
          }
        }
      }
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

const REBASE = `
  mutation($id: ID!, $head: GitObjectID!) {
    updatePullRequestBranch(input: { pullRequestId: $id, expectedHeadOid: $head, updateMethod: REBASE }) {
      pullRequest { number }
    }
  }
`;

/** The conclusions of a check run, and the states of a status, that keep a pull request from merging until someone acts. */
const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const FAILED_STATES = new Set(['FAILURE', 'ERROR']);

const oneOf = <T extends string>(value: unknown, known: readonly T[], otherwise: T): T => {
  return known.includes(value as T) ? (value as T) : otherwise;
};

const toPullRequest = (node: unknown): PullRequest | null => {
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

/** The open pull requests of the repository that a run can have to do with, and the name of the default branch. */
const readPullRequests = (owner: string, name: string, label: string): { defaultBranch: string; pullRequests: PullRequest[] } => {
  const found: PullRequest[] = [];
  let defaultBranch = '';
  let after: string | null = null;
  for (;;) {
    const data = query(LIST, { owner, name, after });
    defaultBranch = textAt(data, 'repository', 'defaultBranchRef', 'name');
    for (const node of listAt(data, 'repository', 'pullRequests', 'nodes')) {
      const pullRequest = toPullRequest(node);
      if (pullRequest !== null && (pullRequest.autoMergeEnabledAt !== null || (label !== '' && pullRequest.labels.includes(label)))) {
        found.push(pullRequest);
      }
    }
    const next = at(data, 'repository', 'pullRequests', 'pageInfo', 'hasNextPage') === true
      ? textAt(data, 'repository', 'pullRequests', 'pageInfo', 'endCursor')
      : '';
    if (next === '') {
      break;
    }
    if (MAX_PULL_REQUESTS <= found.length) {
      warning(`More than ${MAX_PULL_REQUESTS} open pull requests wait or carry the label. The run goes on with the first ${MAX_PULL_REQUESTS}.`);
      break;
    }
    after = next;
  }
  if (defaultBranch === '') {
    throw new Error('GitHub named no default branch for the repository.');
  }
  return { defaultBranch, pullRequests: found.slice(0, MAX_PULL_REQUESTS) };
};

const api = (owner: string, name: string, appToken: string): Api => {
  /** Whether the token of the job may ask which checks are required. Asked once, and remembered. */
  let requiredKnown = true;

  const readChecks = (pullRequest: PullRequest, required: boolean): { name: string; failed: boolean; required: boolean }[] | null => {
    const checks: { name: string; failed: boolean; required: boolean }[] = [];
    let after: string | null = null;
    for (;;) {
      const answer = graphql(checksQuery(required), { owner, name, number: pullRequest.number, after });
      if (0 < answer.errors.length || answer.data === null) {
        if (required) {
          return null;
        }
        throw new Error(`GitHub did not name the checks of #${pullRequest.number}: ${answer.errors.join(' / ') || 'no data'}`);
      }
      const [node] = listAt(answer.data, 'repository', 'pullRequest', 'commits', 'nodes');
      const commit = at(node, 'commit');
      // The checks of another commit than the one that was judged say nothing about it.
      if (textAt(commit, 'oid') !== pullRequest.headRefOid) {
        return checks;
      }
      for (const context of listAt(commit, 'statusCheckRollup', 'contexts', 'nodes')) {
        const isRun = textAt(context, '__typename') === 'CheckRun';
        checks.push({
          name: textAt(context, isRun ? 'name' : 'context'),
          failed: isRun ? FAILED_CONCLUSIONS.has(textAt(context, 'conclusion')) : FAILED_STATES.has(textAt(context, 'state')),
          required: at(context, 'isRequired') === true,
        });
      }
      const next = at(commit, 'statusCheckRollup', 'contexts', 'pageInfo', 'hasNextPage') === true
        ? textAt(commit, 'statusCheckRollup', 'contexts', 'pageInfo', 'endCursor')
        : '';
      if (next === '') {
        return checks;
      }
      after = next;
    }
  };

  const refreshOnce = (number: number): PullRequest | null => {
    return toPullRequest(at(query(ONE, { owner, name, number }), 'repository', 'pullRequest'));
  };

  return {
    refresh: (number) => {
      let pullRequest = refreshOnce(number);
      // GitHub works out whether a pull request conflicts when it is asked, and answers before it knows.
      for (let attempt = 1; attempt < MERGEABLE_ATTEMPTS && pullRequest?.state === 'OPEN' && pullRequest.mergeable === 'UNKNOWN'; attempt += 1) {
        sleep(MERGEABLE_WAIT);
        pullRequest = refreshOnce(number);
      }
      return pullRequest;
    },
    behindBy: (base, head) => {
      const behind = Number(gh(['api', `repos/${owner}/${name}/compare/${base}...${head}`, '--jq', '.behind_by']));
      if (!Number.isInteger(behind)) {
        throw new TypeError(`GitHub did not say how far ${head} is behind ${base}.`);
      }
      return behind;
    },
    failedChecks: (pullRequest) => {
      let checks = requiredKnown ? readChecks(pullRequest, true) : null;
      if (checks === null) {
        if (requiredKnown) {
          warning('GitHub did not say which checks are required, so every check counts.');
          requiredKnown = false;
        }
        checks = readChecks(pullRequest, false) ?? [];
      }
      // Where the base branch requires none, all of them count.
      const counted = checks.some((check) => check.required) ? checks.filter((check) => check.required) : checks;
      return [...new Set(counted.filter((check) => check.failed).map((check) => check.name))];
    },
    gaveUp: (pullRequest) => {
      const data = query(COMMENTS, { owner, name, number: pullRequest.number });
      const marker = gaveUpMarker(pullRequest.headRefOid);
      return listAt(data, 'repository', 'pullRequest', 'comments', 'nodes').some((comment) => textAt(comment, 'body').includes(marker));
    },
    rebase: (pullRequest) => {
      const answer = graphql(REBASE, { id: pullRequest.id, head: pullRequest.headRefOid }, appToken);
      return answer.errors.length === 0 ? { ok: true } : { ok: false, message: answer.errors.join('\n') };
    },
    removeLabel: (number, label) => {
      // A label that is gone already is what was wanted.
      if (refreshOnce(number)?.labels.includes(label) === true) {
        gh(['api', '--method', 'DELETE', `repos/${owner}/${name}/issues/${number}/labels/${encodeURIComponent(label)}`, '--silent'], { token: appToken });
      }
    },
    comment: (number, body) => {
      gh(['api', '--method', 'POST', `repos/${owner}/${name}/issues/${number}/comments`, '--input', '-', '--silent'], { input: JSON.stringify({ body }), token: appToken });
    },
  };
};

process.exitCode = await main(() => {
  const { values, positionals } = parseArgs({
    options: {
      'label': { type: 'string', default: 'rebase' },
      'resolve-conflicts': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });
  if (0 < positionals.length) {
    throw new Error('Usage: node next.ts [--label <name>] [--resolve-conflicts] [--dry-run]');
  }
  const label = values.label.trim();
  const dryRun = values['dry-run'];
  const appToken = process.env['APP_TOKEN'] ?? '';
  if (appToken === '' && !dryRun) {
    throw new Error('APP_TOKEN holds no token of the GitHub App, and the token of the job must not rebase a branch: its checks would not run.');
  }
  const { owner, name } = repositoryOf();
  const { defaultBranch, pullRequests } = readPullRequests(owner, name, label);
  const options: Options = { defaultBranch, label, resolveConflicts: values['resolve-conflicts'], dryRun };
  const outcome = decide(api(owner, name, appToken), pullRequests, options);

  setOutput('result', outcome.result);
  setOutput('pull-request', outcome.pullRequest === null ? '' : String(outcome.pullRequest));
  setOutput('conflict', outcome.conflict === null ? '' : String(outcome.conflict.number));
  setOutput('conflict-head', outcome.conflict?.head ?? '');
  setOutput('conflict-base', outcome.conflict?.base ?? '');
  addSummary(summaryOf(outcome, options));
  for (const text of outcome.warnings) {
    warning(text);
  }
  print({ result: outcome.result, pullRequest: outcome.pullRequest, conflict: outcome.conflict, requested: outcome.requested, queue: outcome.queue });
  if (outcome.failed) {
    process.stderr.write('Every rebase that was tried was refused. See the warnings for what GitHub answered.\n');
    return 1;
  }
  return 0;
});
