/**
 * Decides what a run of `actions/select` does: which one of the pull requests that wait to
 * merge is asked to be rebased, and which one that conflicts is asked to be resolved. A pull
 * request is asked for with the label, and the run that label starts does the rest.
 *
 * GitHub is reached through an `Api` the caller gives, so that the order of the decisions
 * can be tried without it. select.ts gives the one that asks GitHub.
 */

/** A pull request as a run reads it. */
export type PullRequest = {
  /** The ID of the pull request in the GraphQL API. */
  id: string;
  number: number;
  url: string;
  title: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  /** Whether its branch is in another repository: a fork. */
  isCrossRepository: boolean;
  baseRefName: string;
  /** The commit the base branch is at, or null when the branch is gone. */
  baseOid: string | null;
  headRefName: string;
  headRefOid: string;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  /** When it was asked to merge on its own, or null when it was not. */
  autoMergeEnabledAt: string | null;
  labels: string[];
};

/** What was recorded about one head of a pull request: its conflict was given up, or GitHub refused to rebase it. */
export type Mark = 'gave-up' | 'refused';

export type Api = {
  /** Reads one pull request again, waiting for GitHub to say whether it conflicts. Null when it cannot be read. */
  refresh: (number: number) => PullRequest | null;
  /** How many commits of the base a head lacks. */
  behindBy: (base: string, head: string) => number;
  /** The names of the checks of the head that failed, among the ones the pull request requires. */
  failedChecks: (pullRequest: PullRequest) => string[];
  /** Whether that was recorded for the head the pull request has now. */
  recorded: (pullRequest: PullRequest, mark: Mark) => boolean;
  /** Puts the label on the pull request, which starts the run that rebases it or resolves its conflict. */
  request: (pullRequest: PullRequest) => void;
};

export type Options = {
  defaultBranch: string;
  /** The name of the label that asks for a pull request. */
  label: string;
  dryRun: boolean;
};

/** A check of the head of a pull request: a job of a workflow, a check run of an App, or a commit status. */
export type Check = {
  name: string;
  failed: boolean;
  /** Whether the base branch requires it of this pull request. */
  required: boolean;
  /** The workflow whose job it is and the number of that run, or null when it is no job of a workflow, or GitHub did not say. */
  run: { workflow: string; number: number } | null;
};

/** One line of the summary: a pull request, what state it is in, and what was done about it. */
export type Row = {
  number: number;
  title: string;
  url: string;
  state: string;
  action: string;
};

export type Outcome = {
  /** About the pull requests that wait to merge: one was asked to be rebased, one is on its way, or there is nothing to do. */
  result: 'requested' | 'in-progress' | 'idle';
  /** The waiting pull request that was asked to be rebased. */
  pullRequest: number | null;
  /** The waiting pull request whose conflict was asked to be resolved. */
  conflict: number | null;
  queue: Row[];
};

export const STATES = {
  current: '最新',
  behind: '遅れ',
  conflict: 'コンフリクト',
  review: 'レビュー待ち',
  failed: '失敗',
  waiting: '順番待ち',
  gone: '対象外',
} as const;

/** Whether a pull request carries a label. GitHub tells labels apart without regard to case. */
export const carries = (pullRequest: PullRequest, label: string): boolean => {
  return pullRequest.labels.some((name) => name.toLowerCase() === label.toLowerCase());
};

/**
 * The checks GitHub counts. A workflow can run more than once for one commit, when another
 * event starts it again: the base branch of the pull request changes, or a label is put on.
 * GitHub judges a required check by the newest run of its workflow, so the jobs of an older
 * run say nothing, even one that failed.
 */
export const currentChecks = (checks: Check[]): Check[] => {
  const newest = new Map<string, number>();
  for (const { run } of checks) {
    if (run !== null) {
      newest.set(run.workflow, Math.max(newest.get(run.workflow) ?? run.number, run.number));
    }
  }
  return checks.filter(({ run }) => run === null || run.number === newest.get(run.workflow));
};

/** The names of the checks that failed, among the ones the pull request requires. */
export const failedAmong = (checks: Check[]): string[] => {
  const current = currentChecks(checks);
  // Where the base branch requires none, all of them count.
  const counted = current.some((check) => check.required) ? current.filter((check) => check.required) : current;
  return [...new Set(counted.filter((check) => check.failed).map((check) => check.name))];
};

/** The pull requests that wait to merge into the default branch, in the order they were asked to. */
export const queueOf = (pullRequests: PullRequest[], defaultBranch: string): PullRequest[] => {
  return pullRequests
    .filter((pullRequest) => {
      return pullRequest.state === 'OPEN'
        && !pullRequest.isDraft
        && !pullRequest.isCrossRepository
        && pullRequest.baseRefName === defaultBranch
        && pullRequest.autoMergeEnabledAt !== null;
    })
    .toSorted((first, second) => {
      const order = Date.parse(first.autoMergeEnabledAt ?? '') - Date.parse(second.autoMergeEnabledAt ?? '');
      return order === 0 ? first.number - second.number : order;
    });
};

export const decide = (api: Api, pullRequests: PullRequest[], options: Options): Outcome => {
  const outcome: Outcome = { result: 'idle', pullRequest: null, conflict: null, queue: [] };

  const row = (pullRequest: PullRequest, state: string, action: string): void => {
    outcome.queue.push({ number: pullRequest.number, title: pullRequest.title, url: pullRequest.url, state, action });
  };

  /** Whether GitHub says the pull request conflicts, asked again when it was still working that out. */
  const settled = (pullRequest: PullRequest): PullRequest | null => {
    return pullRequest.mergeable === 'UNKNOWN' ? api.refresh(pullRequest.number) : pullRequest;
  };

  /** Asks for a pull request with the label, and returns what the summary says about it. */
  const request = (pullRequest: PullRequest, what: string): string => {
    if (options.dryRun) {
      return `${what}を依頼します（dry-run のため、何もしていません）。`;
    }
    api.request(pullRequest);
    // A run takes the label off as soon as it begins. One that stayed on belongs to a run that has not begun, or never did.
    return carries(pullRequest, options.label)
      ? `${what}を依頼しました。ラベルが付いたままだったので、付け直しました。`
      : `${what}を依頼しました。`;
  };

  // Oldest first. After the one that is on its way or was asked to be rebased, the rest are
  // only looked at for a conflict to resolve.
  let stopped = false;
  for (const given of queueOf(pullRequests, options.defaultBranch)) {
    const waiting = (): void => row(given, STATES.waiting, '前の PR がマージされるのを待ちます。');
    if (stopped && outcome.conflict !== null) {
      waiting();
      continue;
    }
    if (given.reviewDecision === 'REVIEW_REQUIRED' || given.reviewDecision === 'CHANGES_REQUESTED') {
      row(given, STATES.review, '承認されるまで飛ばします。');
      continue;
    }
    const failed = api.failedChecks(given);
    if (0 < failed.length) {
      row(given, STATES.failed, `必須のチェックが失敗しているので飛ばします: ${failed.join('、')}`);
      continue;
    }
    const pullRequest = settled(given);
    if (pullRequest === null || pullRequest.state !== 'OPEN') {
      row(given, STATES.gone, 'open でなくなりました。');
      continue;
    }
    if (pullRequest.baseOid === null) {
      row(given, STATES.gone, 'ベースブランチがありません。');
      continue;
    }
    if (api.behindBy(pullRequest.baseOid, pullRequest.headRefOid) === 0) {
      if (stopped) {
        waiting();
      } else {
        outcome.result = 'in-progress';
        stopped = true;
        row(given, STATES.current, 'チェックの結果を待っています。後ろの PR は rebase しません。');
      }
      continue;
    }
    if (pullRequest.mergeable === 'CONFLICTING') {
      if (outcome.conflict !== null) {
        row(given, STATES.conflict, 'コンフリクトしているので飛ばします。この実行では別の PR の解消を依頼しました。');
      } else if (api.recorded(pullRequest, 'gave-up')) {
        row(given, STATES.conflict, 'コンフリクトしているので飛ばします。この HEAD の解消はあきらめた記録があります。');
      } else {
        outcome.conflict = pullRequest.number;
        row(given, STATES.conflict, `コンフリクトしているので飛ばします。${request(pullRequest, 'コンフリクトの解消')}`);
      }
      continue;
    }
    if (stopped) {
      waiting();
      continue;
    }
    if (api.recorded(pullRequest, 'refused')) {
      row(given, STATES.behind, 'この HEAD は rebase できなかった記録があるので飛ばします。');
      continue;
    }
    outcome.result = 'requested';
    outcome.pullRequest = pullRequest.number;
    stopped = true;
    row(given, STATES.behind, request(pullRequest, 'rebase '));
  }

  return outcome;
};

const cell = (text: string): string => text.replaceAll('|', String.raw`\|`).replaceAll(/\s+/g, ' ');

export const tableOf = (rows: Row[]): string[] => [
  '| PR | 状態 | したこと |',
  '|----|------|----------|',
  ...rows.map((entry) => `| [#${entry.number}](${entry.url}) ${cell(entry.title)} | ${entry.state} | ${cell(entry.action)} |`),
];

/** The summary of a run, as Markdown, for the page of the run. */
export const summaryOf = (outcome: Outcome, options: Options): string => {
  return [
    '## pr-rebaser',
    '',
    ...(options.dryRun ? ['**dry-run です。GitHub の上では何も変えていません。**', ''] : []),
    `### \`${options.defaultBranch}\` へのマージを待っている PR`,
    '',
    ...(outcome.queue.length === 0 ? ['auto-merge がオンの PR はありません。'] : tableOf(outcome.queue)),
    '',
    ...(options.dryRun || (outcome.pullRequest === null && outcome.conflict === null)
      ? []
      : [`依頼した PR は、\`${options.label}\` ラベルで始まる別の実行が扱います。`, '']),
  ].join('\n');
};
