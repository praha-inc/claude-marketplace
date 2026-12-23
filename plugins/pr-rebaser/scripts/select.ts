/**
 * Chooses the pull request that is rebased next, among the ones that wait to merge into the
 * default branch, and puts the label on it that asks for the rebase. It is what
 * `actions/select` runs. queue.ts decides, and this script asks GitHub and puts the label on.
 *
 * Usage: node select.ts [--label <name>] [--dry-run]
 *
 * The environment holds the tokens, so that neither is part of a command:
 *
 * - `GH_TOKEN`: the token of the job, which only reads.
 * - `APP_TOKEN`: a token of the GitHub App, which puts the label on. A label the token of the
 *   job put on would start no workflow.
 * - `GITHUB_REPOSITORY`: the repository, as `owner/name`.
 *
 * Nothing is rebased here. The label starts another run of the workflow, for that pull
 * request, and `actions/rebase` rebases it there. The step gets the outputs `result`,
 * `pull-request` and `conflict`.
 */
import { parseArgs } from 'node:util';

import { behindBy, FIELDS, recorded, refresh, toPullRequest } from './pull-request.ts';
import { carries, decide, failedAmong, summaryOf } from './queue.ts';
import { addSummary, at, graphql, listAt, main, MAX_PULL_REQUESTS, print, putLabel, query, repositoryOf, setOutput, textAt, warning } from './shared.ts';

import type { Repository } from './pull-request.ts';
import type { Api, Check, Options, PullRequest } from './queue.ts';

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

/** What a query for the checks asks of each one. A part the token may not ask for is left out. */
type Asked = {
  /** Whether the base branch requires the check. */
  required: boolean;
  /** Which run of which workflow a check run belongs to. */
  runs: boolean;
};

/** From everything to the least, in the order they are tried when GitHub refuses a query. */
const ASKED: Asked[] = [
  { required: true, runs: true },
  { required: true, runs: false },
  { required: false, runs: true },
  { required: false, runs: false },
];

/** The checks of the head of a pull request. */
const checksQuery = ({ required, runs }: Asked): string => `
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
                    ... on CheckRun {
                      name
                      conclusion
                      ${required ? 'isRequired(pullRequestNumber: $number)' : ''}
                      ${runs ? 'checkSuite { workflowRun { runNumber workflow { id } } }' : ''}
                    }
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

/** The conclusions of a check run, and the states of a status, that keep a pull request from merging until someone acts. */
const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const FAILED_STATES = new Set(['FAILURE', 'ERROR']);

/** The open pull requests of the repository that wait to merge, and the name of the default branch. */
const readPullRequests = (repository: Repository): { defaultBranch: string; pullRequests: PullRequest[] } => {
  const found: PullRequest[] = [];
  let defaultBranch = '';
  let after: string | null = null;
  for (;;) {
    const data = query(LIST, { owner: repository.owner, name: repository.name, after });
    defaultBranch = textAt(data, 'repository', 'defaultBranchRef', 'name');
    for (const node of listAt(data, 'repository', 'pullRequests', 'nodes')) {
      const pullRequest = toPullRequest(node);
      if (pullRequest !== null && pullRequest.autoMergeEnabledAt !== null) {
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
      warning(`More than ${MAX_PULL_REQUESTS} open pull requests wait to merge. The run goes on with the first ${MAX_PULL_REQUESTS}.`);
      break;
    }
    after = next;
  }
  if (defaultBranch === '') {
    throw new Error('GitHub named no default branch for the repository.');
  }
  return { defaultBranch, pullRequests: found.slice(0, MAX_PULL_REQUESTS) };
};

const api = (repository: Repository & { full: string }, label: string, appToken: string): Api => {
  /** The place in `ASKED` of what the token of the job may ask. Found once, and remembered. */
  let place = 0;
  /** The place whose shortcomings the log has been told of. */
  let told = 0;

  /** Null when GitHub refused the query, which a query that asks less may get around. */
  const readChecks = (pullRequest: PullRequest, what: Asked): Check[] | null => {
    const checks: Check[] = [];
    let after: string | null = null;
    for (;;) {
      const answer = graphql(checksQuery(what), { owner: repository.owner, name: repository.name, number: pullRequest.number, after });
      if (0 < answer.errors.length || answer.data === null) {
        if (what.required || what.runs) {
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
        const workflow = textAt(context, 'checkSuite', 'workflowRun', 'workflow', 'id');
        const number = at(context, 'checkSuite', 'workflowRun', 'runNumber');
        checks.push({
          name: textAt(context, isRun ? 'name' : 'context'),
          failed: isRun ? FAILED_CONCLUSIONS.has(textAt(context, 'conclusion')) : FAILED_STATES.has(textAt(context, 'state')),
          required: at(context, 'isRequired') === true,
          run: what.runs && workflow !== '' && typeof number === 'number' ? { workflow, number } : null,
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

  return {
    refresh: (number) => refresh(repository, number),
    behindBy: (base, head) => behindBy(repository, base, head),
    failedChecks: (pullRequest) => {
      for (;;) {
        const asked = ASKED[place] ?? { required: false, runs: false };
        const checks = readChecks(pullRequest, asked);
        if (checks === null) {
          place += 1;
          continue;
        }
        if (told !== place) {
          told = place;
          if (!asked.required) {
            warning('GitHub did not say which checks are required, so every check counts.');
          }
          if (!asked.runs) {
            warning('GitHub did not say which run of a workflow a check belongs to, so a check that failed counts even when a newer run of its workflow replaced it. Give the job the permission `actions: read`.');
          }
        }
        return failedAmong(checks);
      }
    },
    recorded: (pullRequest, mark) => recorded(repository, pullRequest, mark),
    request: (pullRequest) => putLabel(repository.full, pullRequest.number, label, carries(pullRequest, label), appToken),
  };
};

process.exitCode = await main(() => {
  const { values, positionals } = parseArgs({
    options: {
      'label': { type: 'string', default: 'rebase' },
      'dry-run': { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });
  const label = values.label.trim();
  if (0 < positionals.length || label === '') {
    throw new Error('Usage: node select.ts [--label <name>] [--dry-run]');
  }
  const dryRun = values['dry-run'];
  const appToken = process.env['APP_TOKEN'] ?? '';
  if (appToken === '' && !dryRun) {
    throw new Error('APP_TOKEN holds no token of the GitHub App, and the token of the job must not put the label on: no workflow would start for it.');
  }
  const repository = repositoryOf();
  const { defaultBranch, pullRequests } = readPullRequests(repository);
  const options: Options = { defaultBranch, label, dryRun };
  const outcome = decide(api(repository, label, appToken), pullRequests, options);

  setOutput('result', outcome.result);
  setOutput('pull-request', outcome.pullRequest === null ? '' : String(outcome.pullRequest));
  setOutput('conflict', outcome.conflict === null ? '' : String(outcome.conflict));
  addSummary(summaryOf(outcome, options));
  print(outcome);
  return 0;
});
