/**
 * The checks of a pull request, and which of them say whether there is something to fix.
 */
import { ghJson } from './shared.ts';

import type { FailingCheck } from './shared.ts';

export type Check = {
  __typename: string;
  /** Whether the base branch requires the check, so that the pull request cannot be merged without it. */
  isRequired?: boolean;
  name?: string;
  status?: string;
  conclusion?: string;
  detailsUrl?: string;
  checkSuite?: { workflowRun: { workflow: { name: string } } | null } | null;
  context?: string;
  state?: string;
  targetUrl?: string;
};

/** The checks of the commit a pull request is at, each with whether the base branch requires it. */
const CHECKS = `
  query($owner: String!, $name: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        statusCheckRollup {
          contexts(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on CheckRun {
                name
                status
                conclusion
                detailsUrl
                isRequired(pullRequestNumber: $number)
                checkSuite { workflowRun { workflow { name } } }
              }
              ... on StatusContext {
                context
                state
                targetUrl
                isRequired(pullRequestNumber: $number)
              }
            }
          }
        }
      }
    }
  }
`;

export type ChecksPage = {
  data: {
    repository: {
      pullRequest: {
        statusCheckRollup: {
          contexts: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Check[] };
        } | null;
      };
    };
  };
};

/**
 * Reads the checks of a pull request, page by page. `read` is how GitHub is asked, which is
 * what a test replaces.
 */
export const fetchChecks = (repository: string, number: number, read: (args: string[]) => ChecksPage = ghJson): Check[] => {
  const [owner = '', name = ''] = repository.split('/');
  const checks: Check[] = [];
  let after: string | null = null;
  do {
    const page = read([
      'api',
      'graphql',
      '-f',
      `query=${CHECKS}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `number=${number}`,
      ...(after === null ? [] : ['-f', `after=${after}`]),
    ]);
    const contexts = page.data.repository.pullRequest.statusCheckRollup?.contexts;
    checks.push(...(contexts?.nodes ?? []));
    after = contexts?.pageInfo.hasNextPage === true ? contexts.pageInfo.endCursor : null;
  } while (after !== null);
  return checks;
};

const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE']);
const FAILED_STATES = new Set(['FAILURE', 'ERROR']);
const WORKFLOW_RUN = /\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/;

const isPending = (check: Check): boolean => {
  return check.__typename === 'CheckRun'
    ? check.status !== 'COMPLETED'
    : check.state === 'PENDING' || check.state === 'EXPECTED';
};

const toFailingCheck = (check: Check): FailingCheck | null => {
  if (check.__typename === 'CheckRun') {
    if (!FAILED_CONCLUSIONS.has(check.conclusion ?? '')) {
      return null;
    }
    const [, run, job] = WORKFLOW_RUN.exec(check.detailsUrl ?? '') ?? [];
    return {
      name: [check.checkSuite?.workflowRun?.workflow.name, check.name].filter((part) => part !== undefined && part !== '').join(' / '),
      conclusion: check.conclusion ?? '',
      url: check.detailsUrl ?? null,
      run: run === undefined ? null : Number(run),
      job: job === undefined ? null : Number(job),
      logFile: null,
    };
  }
  if (!FAILED_STATES.has(check.state ?? '')) {
    return null;
  }
  return { name: check.context ?? '', conclusion: check.state ?? '', url: check.targetUrl ?? null, run: null, job: null, logFile: null };
};

/**
 * What the checks of a pull request say about it: whether one still runs, and which have
 * failed. The checks that count are the ones the base branch requires, because those are
 * what keeps the pull request from being merged. A check that is not required does not,
 * whether it fails or still runs, and may belong to something that never finishes on its
 * own, such as a review of screenshots. Where the base branch requires none, every check
 * counts.
 */
export const judgeChecks = (checks: Check[]): { required: boolean; running: boolean; failing: FailingCheck[] } => {
  const required = checks.filter((check) => check.isRequired === true);
  const decisive = required.length === 0 ? checks : required;
  return {
    required: 0 < required.length,
    running: decisive.some((check) => isPending(check)),
    failing: decisive.map((check) => toFailingCheck(check)).filter((check) => check !== null),
  };
};
