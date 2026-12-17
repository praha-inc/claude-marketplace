/**
 * Decides what a run of `actions/next` does: which pull requests that were asked for with
 * the label are moved onto their base branch, which one of the pull requests that wait to
 * merge is, and which one that conflicts is handed to the job that resolves.
 *
 * GitHub is reached through an `Api` the caller gives, so that the order of the decisions
 * can be tried without it. next.ts gives the one that asks GitHub.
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

export type Api = {
  /** Reads one pull request again, waiting for GitHub to say whether it conflicts. Null when it cannot be read. */
  refresh: (number: number) => PullRequest | null;
  /** How many commits of the base a head lacks. */
  behindBy: (base: string, head: string) => number;
  /** The names of the checks of the head that failed, among the ones the pull request requires. */
  failedChecks: (pullRequest: PullRequest) => string[];
  /** Whether a resolution was given up for the head the pull request has now. */
  gaveUp: (pullRequest: PullRequest) => boolean;
  /** Asks GitHub to rebase the branch, and returns why it did not. */
  rebase: (pullRequest: PullRequest) => { ok: true } | { ok: false; message: string };
  removeLabel: (number: number, label: string) => void;
  comment: (number: number, body: string) => void;
};

export type Options = {
  defaultBranch: string;
  /** The name of the label that asks for a pull request, or an empty text to listen to none. */
  label: string;
  resolveConflicts: boolean;
  dryRun: boolean;
};

/** One line of the summary: a pull request, what state it is in, and what was done about it. */
export type Row = {
  number: number;
  title: string;
  url: string;
  state: string;
  action: string;
};

export type Candidate = { number: number; head: string; base: string };

export type Outcome = {
  /** About the pull requests that wait to merge: one was rebased, one is on its way, or there is nothing to do. */
  result: 'rebased' | 'in-progress' | 'idle';
  /** The waiting pull request that was rebased. */
  pullRequest: number | null;
  /** The pull request that is handed to the job that resolves. */
  conflict: Candidate | null;
  requested: Row[];
  queue: Row[];
  warnings: string[];
  /** Whether every rebase that was tried was refused for a reason other than a conflict. */
  failed: boolean;
};

/** What became of one pull request that was to be moved onto its base. */
type Moved
  = | { kind: 'current' }
    | { kind: 'rebased' }
    | { kind: 'would-rebase' }
    | { kind: 'conflict'; pullRequest: PullRequest; base: string }
    | { kind: 'gone'; reason: string }
    | { kind: 'refused'; message: string };

const STATES = {
  current: '最新',
  behind: '遅れ',
  conflict: 'コンフリクト',
  review: 'レビュー待ち',
  failed: '失敗',
  waiting: '順番待ち',
  gone: '対象外',
} as const;

/** The comments this script leaves. They are Japanese, like everything this plugin writes for people to read on GitHub. */
export const COMMENTS = {
  conflict: (label: string): string => [
    `\`${label}\` ラベルで rebase を依頼されましたが、ベースブランチとコンフリクトしているため、rebase できませんでした。`,
    '',
    '手元で `/pr-rebaser:rebase` を使うか、コンフリクトを解消して push してください。',
  ].join('\n'),
  refused: (label: string, message: string): string => [
    `\`${label}\` ラベルで rebase を依頼されましたが、rebase できませんでした。GitHub の応答は次のとおりです。`,
    '',
    ...message.split('\n').map((line) => `> ${line}`),
  ].join('\n'),
} as const;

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

/** The pull requests that carry the label, lowest number first. */
export const requestedOf = (pullRequests: PullRequest[], label: string): PullRequest[] => {
  if (label === '') {
    return [];
  }
  return pullRequests
    .filter((pullRequest) => pullRequest.state === 'OPEN' && pullRequest.labels.includes(label))
    .toSorted((first, second) => first.number - second.number);
};

export const decide = (api: Api, pullRequests: PullRequest[], options: Options): Outcome => {
  const outcome: Outcome = { result: 'idle', pullRequest: null, conflict: null, requested: [], queue: [], warnings: [], failed: false };
  /** How many rebases were tried, and how many of them GitHub refused for another reason than a conflict. */
  let tried = 0;
  let refused = 0;
  let rebased = 0;
  /** The pull requests this run rebased: GitHub may not show their new head yet. */
  const moved = new Set<number>();

  const row = (pullRequest: PullRequest, state: string, action: string): Row => {
    return { number: pullRequest.number, title: pullRequest.title, url: pullRequest.url, state, action };
  };

  /** Whether GitHub says the pull request conflicts, asked again when it was still working that out. */
  const settled = (pullRequest: PullRequest): PullRequest | null => {
    return pullRequest.mergeable === 'UNKNOWN' ? api.refresh(pullRequest.number) : pullRequest;
  };

  /**
   * Moves a pull request onto its base branch when nothing stands in the way. When its head
   * moved since it was read, someone pushed, and it is read and judged once more.
   */
  const move = (given: PullRequest, again = true): Moved => {
    const pullRequest = settled(given);
    if (pullRequest === null || pullRequest.state !== 'OPEN') {
      return { kind: 'gone', reason: 'open でなくなりました。' };
    }
    if (pullRequest.baseOid === null) {
      return { kind: 'gone', reason: 'ベースブランチがありません。' };
    }
    const base = pullRequest.baseOid;
    if (api.behindBy(base, pullRequest.headRefOid) === 0) {
      return { kind: 'current' };
    }
    if (pullRequest.mergeable === 'CONFLICTING') {
      return { kind: 'conflict', pullRequest, base };
    }
    if (options.dryRun) {
      return { kind: 'would-rebase' };
    }
    tried += 1;
    const answer = api.rebase(pullRequest);
    if (answer.ok) {
      rebased += 1;
      moved.add(pullRequest.number);
      return { kind: 'rebased' };
    }
    // Why GitHub refused is read from the pull request, not from the words of the refusal.
    const fresh = api.refresh(pullRequest.number);
    if (fresh === null || fresh.state !== 'OPEN') {
      tried -= 1;
      return { kind: 'gone', reason: 'open でなくなりました。' };
    }
    if (fresh.headRefOid !== pullRequest.headRefOid && again) {
      tried -= 1;
      return move(fresh, false);
    }
    if (fresh.mergeable === 'CONFLICTING' && fresh.baseOid !== null) {
      tried -= 1;
      return { kind: 'conflict', pullRequest: fresh, base: fresh.baseOid };
    }
    refused += 1;
    return { kind: 'refused', message: answer.message };
  };

  const candidate = (pullRequest: PullRequest, base: string): void => {
    outcome.conflict = { number: pullRequest.number, head: pullRequest.headRefOid, base };
  };

  // The pull requests a person named with the label come first, whatever waits.
  for (const pullRequest of requestedOf(pullRequests, options.label)) {
    if (pullRequest.isCrossRepository) {
      outcome.requested.push(row(pullRequest, STATES.gone, 'フォークからの PR は扱いません。ラベルはそのままです。'));
      continue;
    }
    const result = move(pullRequest);
    const done = (text: string): string => (options.dryRun ? `${text}（dry-run のため、何もしていません）` : text);
    switch (result.kind) {
      case 'current': {
        if (!options.dryRun) {
          api.removeLabel(pullRequest.number, options.label);
        }
        outcome.requested.push(row(pullRequest, STATES.current, done('すでに最新です。ラベルを外しました。')));
        break;
      }
      case 'rebased': {
        api.removeLabel(pullRequest.number, options.label);
        outcome.requested.push(row(pullRequest, STATES.behind, 'rebase しました。ラベルを外しました。'));
        break;
      }
      case 'would-rebase': {
        outcome.requested.push(row(pullRequest, STATES.behind, 'rebase します（dry-run のため、何もしていません）。'));
        break;
      }
      case 'conflict': {
        if (!options.resolveConflicts) {
          if (!options.dryRun) {
            api.comment(pullRequest.number, COMMENTS.conflict(options.label));
            api.removeLabel(pullRequest.number, options.label);
          }
          outcome.requested.push(row(pullRequest, STATES.conflict, done('コンフリクトしていて rebase できません。コメントして、ラベルを外しました。')));
        } else if (options.dryRun) {
          outcome.requested.push(row(pullRequest, STATES.conflict, '解消の候補です（dry-run のため、何もしていません）。'));
        } else if (outcome.conflict === null) {
          candidate(result.pullRequest, result.base);
          outcome.requested.push(row(pullRequest, STATES.conflict, 'この実行で解消します。'));
        } else {
          outcome.requested.push(row(pullRequest, STATES.conflict, 'この実行では別の PR を解消します。ラベルを付けたまま、次の実行に回します。'));
        }
        break;
      }
      case 'gone': {
        outcome.requested.push(row(pullRequest, STATES.gone, `${result.reason}ラベルはそのままです。`));
        break;
      }
      case 'refused': {
        api.comment(pullRequest.number, COMMENTS.refused(options.label, result.message));
        api.removeLabel(pullRequest.number, options.label);
        outcome.warnings.push(`#${pullRequest.number} could not be rebased: ${result.message}`);
        outcome.requested.push(row(pullRequest, STATES.behind, 'rebase できませんでした。理由をコメントして、ラベルを外しました。'));
        break;
      }
    }
  }

  // Then the pull requests that wait to merge, oldest first. After the one that is on its
  // way or was rebased, the rest are only looked at for a conflict to resolve.
  let stopped = false;
  for (const pullRequest of queueOf(pullRequests, options.defaultBranch)) {
    const looking = options.resolveConflicts && !options.dryRun && outcome.conflict === null;
    if (stopped && !looking) {
      outcome.queue.push(row(pullRequest, STATES.waiting, '前の PR がマージされるのを待ちます。'));
      continue;
    }
    if (moved.has(pullRequest.number)) {
      if (!stopped) {
        outcome.result = 'in-progress';
        stopped = true;
      }
      outcome.queue.push(row(pullRequest, STATES.current, 'ラベルの依頼で rebase しました。チェックの結果を待ちます。'));
      continue;
    }
    if (pullRequest.reviewDecision === 'REVIEW_REQUIRED' || pullRequest.reviewDecision === 'CHANGES_REQUESTED') {
      outcome.queue.push(row(pullRequest, STATES.review, '承認されるまで飛ばします。'));
      continue;
    }
    const failed = api.failedChecks(pullRequest);
    if (0 < failed.length) {
      outcome.queue.push(row(pullRequest, STATES.failed, `必須のチェックが失敗しているので飛ばします: ${failed.join('、')}`));
      continue;
    }
    if (stopped) {
      // Only whether it conflicts matters now.
      const settledOne = settled(pullRequest);
      const base = settledOne?.baseOid ?? null;
      if (settledOne !== null && base !== null && settledOne.mergeable === 'CONFLICTING' && api.behindBy(base, settledOne.headRefOid) !== 0) {
        if (api.gaveUp(settledOne)) {
          outcome.queue.push(row(pullRequest, STATES.conflict, 'この HEAD の解消はあきらめた記録があります。人の対応を待ちます。'));
        } else {
          candidate(settledOne, base);
          outcome.queue.push(row(pullRequest, STATES.conflict, 'この実行で解消します。'));
        }
      } else {
        outcome.queue.push(row(pullRequest, STATES.waiting, '前の PR がマージされるのを待ちます。'));
      }
      continue;
    }
    const result = move(pullRequest);
    switch (result.kind) {
      case 'current': {
        outcome.result = 'in-progress';
        stopped = true;
        outcome.queue.push(row(pullRequest, STATES.current, 'チェックの結果を待っています。後ろの PR は rebase しません。'));
        break;
      }
      case 'rebased': {
        outcome.result = 'rebased';
        outcome.pullRequest = pullRequest.number;
        stopped = true;
        outcome.queue.push(row(pullRequest, STATES.behind, 'rebase しました。'));
        break;
      }
      case 'would-rebase': {
        outcome.result = 'rebased';
        outcome.pullRequest = pullRequest.number;
        stopped = true;
        outcome.queue.push(row(pullRequest, STATES.behind, 'rebase します（dry-run のため、何もしていません）。'));
        break;
      }
      case 'conflict': {
        if (!options.resolveConflicts) {
          outcome.queue.push(row(pullRequest, STATES.conflict, 'コンフリクトしているので飛ばします。人の対応を待ちます。'));
        } else if (options.dryRun) {
          outcome.queue.push(row(pullRequest, STATES.conflict, 'コンフリクトしているので飛ばします（dry-run のため、解消はしません）。'));
        } else if (outcome.conflict !== null) {
          outcome.queue.push(row(pullRequest, STATES.conflict, 'コンフリクトしているので飛ばします。この実行では別の PR を解消します。'));
        } else if (api.gaveUp(result.pullRequest)) {
          outcome.queue.push(row(pullRequest, STATES.conflict, 'コンフリクトしているので飛ばします。この HEAD の解消はあきらめた記録があります。'));
        } else {
          candidate(result.pullRequest, result.base);
          outcome.queue.push(row(pullRequest, STATES.conflict, 'コンフリクトしているので飛ばします。この実行で解消します。'));
        }
        break;
      }
      case 'gone': {
        outcome.queue.push(row(pullRequest, STATES.gone, result.reason));
        break;
      }
      case 'refused': {
        outcome.warnings.push(`#${pullRequest.number} could not be rebased: ${result.message}`);
        outcome.queue.push(row(pullRequest, STATES.behind, `rebase できなかったので飛ばします: ${result.message.replaceAll(/\s+/g, ' ')}`));
        break;
      }
    }
  }

  outcome.failed = 0 < tried && rebased === 0 && refused === tried;
  return outcome;
};

const cell = (text: string): string => text.replaceAll('|', String.raw`\|`).replaceAll(/\s+/g, ' ');

const table = (rows: Row[]): string[] => [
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
    ...(options.label === ''
      ? []
      : [`### \`${options.label}\` ラベルで依頼された PR`, '', ...(outcome.requested.length === 0 ? ['ありません。'] : table(outcome.requested)), '']),
    `### \`${options.defaultBranch}\` へのマージを待っている PR`,
    '',
    ...(outcome.queue.length === 0 ? ['auto-merge がオンの PR はありません。'] : table(outcome.queue)),
    '',
    ...(outcome.conflict === null ? [] : [`#${outcome.conflict.number} のコンフリクトを、この実行の後のジョブで解消します。`, '']),
  ].join('\n');
};
