/**
 * Rebases the one pull request the label was put on, whoever put it on: a person, or
 * `actions/select` for the pull request whose turn it is. It is what `actions/rebase` runs,
 * in the run the label starts.
 *
 * Usage: node rebase.ts [--label <name>]
 *
 * Which pull request it is about is read from the event that started the workflow. The
 * environment holds the tokens, so that neither is part of a command:
 *
 * - `GH_TOKEN`: the token of the job, which only reads.
 * - `APP_TOKEN`: a token of the GitHub App, which removes the label, rebases the branch and
 *   comments. A branch the token of the job updated would not have its checks run.
 * - `GITHUB_REPOSITORY`: the repository, as `owner/name`.
 * - `GITHUB_EVENT_PATH`: the file of the event.
 *
 * The rebase is asked of GitHub, which does it on its side: nothing is checked out, and no
 * code of the repository runs. The step gets the outputs `result`, and `conflict`, which is
 * `true` when the pull request conflicts and the jobs that resolve are to deal with it.
 *
 * The label is the request, and this script takes it off before anything else: a run takes
 * a request on by removing its label. So a label never stays behind when a run ends early,
 * and a pull request without the label was taken on by another run.
 *
 * A label a person put on asks whatever was recorded on the pull request before. One the
 * GitHub App put on does not: `actions/select` chooses no head with a record, and a record
 * that was left since, by a run that was still going, stands.
 */
import { parseArgs } from 'node:util';

import { behindBy, recorded, refresh } from './pull-request.ts';
import { carries, STATES, tableOf } from './queue.ts';
import { addSummary, errorMessage, eventPullRequest, gh, graphql, main, print, refusedMarker, repositoryOf, sameLabel, setOutput, takeLabel, warning } from './shared.ts';

import type { PullRequest } from './queue.ts';

const REBASE = `
  mutation($id: ID!, $head: GitObjectID!) {
    updatePullRequestBranch(input: { pullRequestId: $id, expectedHeadOid: $head, updateMethod: REBASE }) {
      pullRequest { number }
    }
  }
`;

/** What became of the pull request. */
type Moved
  = | { kind: 'current'; pullRequest: PullRequest }
    | { kind: 'rebased'; pullRequest: PullRequest }
    | { kind: 'conflict'; pullRequest: PullRequest }
    | { kind: 'skipped'; reason: string }
    | { kind: 'refused'; pullRequest: PullRequest; message: string };

/** The comment that says GitHub refused. It is Japanese, like everything this plugin writes for people to read on GitHub. */
const refusedComment = (pullRequest: PullRequest, label: string, message: string): string => [
  `ベースブランチ（\`${pullRequest.baseRefName}\`）への rebase を GitHub に依頼しましたが、できませんでした。GitHub の応答は次のとおりです。`,
  '',
  ...message.split('\n').map((line) => `> ${line}`),
  '',
  `手元で \`/pr-rebaser:rebase\` を使うか、原因を取り除いてから \`${label}\` ラベルを貼ってください。新しいコミットが push されるまで、CI がこの PR を自分から rebase することはありません。`,
  '',
  refusedMarker(pullRequest.headRefOid),
].join('\n');

process.exitCode = await main(() => {
  const { values, positionals } = parseArgs({
    options: { label: { type: 'string', default: 'rebase' } },
    allowPositionals: true,
  });
  const label = values.label.trim();
  if (0 < positionals.length || label === '') {
    throw new Error('Usage: node rebase.ts [--label <name>]');
  }
  const appToken = process.env['APP_TOKEN'] ?? '';
  if (appToken === '') {
    throw new Error('APP_TOKEN holds no token of the GitHub App, and the token of the job must not rebase a branch: its checks would not run.');
  }
  const repository = repositoryOf();
  const event = eventPullRequest();
  const { number } = event;

  /**
   * Takes the request on: reads the pull request, and takes the label off it. Returns why
   * there is nothing to do when the pull request is none to deal with, or carries no label.
   */
  const claim = (): PullRequest | string => {
    const pullRequest = refresh(repository, number);
    if (pullRequest === null || pullRequest.state !== 'OPEN') {
      return `#${number} は open ではありません。`;
    }
    if (pullRequest.isCrossRepository) {
      return `#${number} はフォークからの PR なので扱いません。ラベルはそのままです。`;
    }
    if (!carries(pullRequest, label)) {
      return `#${number} に \`${label}\` ラベルがもう付いていません。依頼は別の実行が引き受けています。`;
    }
    try {
      takeLabel(repository.full, number, label, appToken);
    } catch (error) {
      warning(`The label "${label}" could not be removed from #${number}: ${errorMessage(error)}`);
    }
    return pullRequest;
  };

  /** A pull request that conflicts is handed on, unless the App asked and its conflict was given up before. */
  const conflict = (pullRequest: PullRequest): Moved => {
    return event.byBot && recorded(repository, pullRequest, 'gave-up')
      ? { kind: 'skipped', reason: `#${number} はコンフリクトしていますが、この HEAD の解消はあきらめた記録があります。人の対応を待ちます。` }
      : { kind: 'conflict', pullRequest };
  };

  /**
   * Moves the pull request onto its base branch when nothing stands in the way. When its head
   * moved while GitHub was asked, someone pushed, and it is read and judged once more.
   */
  const move = (pullRequest: PullRequest, again = true): Moved => {
    if (pullRequest.baseOid === null) {
      return { kind: 'skipped', reason: `#${number} のベースブランチがありません。` };
    }
    if (behindBy(repository, pullRequest.baseOid, pullRequest.headRefOid) === 0) {
      return { kind: 'current', pullRequest };
    }
    if (pullRequest.mergeable === 'CONFLICTING') {
      return conflict(pullRequest);
    }
    if (event.byBot && recorded(repository, pullRequest, 'refused')) {
      return { kind: 'skipped', reason: `#${number} のこの HEAD は、rebase できなかった記録があります。人の対応を待ちます。` };
    }
    const answer = graphql(REBASE, { id: pullRequest.id, head: pullRequest.headRefOid }, appToken);
    if (answer.errors.length === 0) {
      return { kind: 'rebased', pullRequest };
    }
    // Why GitHub refused is read from the pull request, not from the words of the refusal.
    const fresh = refresh(repository, number);
    if (fresh === null || fresh.state !== 'OPEN') {
      return { kind: 'skipped', reason: `#${number} は open でなくなりました。` };
    }
    if (fresh.headRefOid !== pullRequest.headRefOid && again) {
      return move(fresh, false);
    }
    if (fresh.mergeable === 'CONFLICTING' && fresh.baseOid !== null) {
      return conflict(fresh);
    }
    return { kind: 'refused', pullRequest: fresh, message: answer.errors.join('\n') };
  };

  // The workflow starts for every label, and its condition lets only this one through. Checked again here.
  const run = (): Moved => {
    if (event.action === 'labeled' && !sameLabel(event.label, label)) {
      return { kind: 'skipped', reason: `付けられたラベルは \`${label}\` ではありません。` };
    }
    const claimed = claim();
    return typeof claimed === 'string' ? { kind: 'skipped', reason: claimed } : move(claimed);
  };
  const moved = run();

  const report = (state: string, action: string): void => {
    const lines = 'pullRequest' in moved
      ? tableOf([{ number, title: moved.pullRequest.title, url: moved.pullRequest.url, state, action }])
      : [action];
    addSummary(['## pr-rebaser', '', ...lines, ''].join('\n'));
  };

  setOutput('result', moved.kind);
  setOutput('conflict', moved.kind === 'conflict' ? 'true' : 'false');
  print({ pullRequest: number, result: moved.kind, ...('reason' in moved ? { reason: moved.reason } : {}) });
  switch (moved.kind) {
    case 'current': {
      report(STATES.current, 'すでに最新です。');
      return 0;
    }
    case 'rebased': {
      report(STATES.behind, 'rebase しました。');
      return 0;
    }
    case 'conflict': {
      report(STATES.conflict, 'この実行の後のジョブで、コンフリクトを解消します。');
      return 0;
    }
    case 'skipped': {
      report('', moved.reason);
      return 0;
    }
    case 'refused': {
      gh(['api', '--method', 'POST', `repos/${repository.full}/issues/${number}/comments`, '--input', '-', '--silent'], {
        input: JSON.stringify({ body: refusedComment(moved.pullRequest, label, moved.message) }),
        token: appToken,
      });
      report(STATES.behind, 'rebase できませんでした。理由をコメントしました。');
      process.stderr.write(`#${number} could not be rebased: ${moved.message}\n`);
      return 1;
    }
  }
});
