/**
 * Pushes the resolution of one pull request, or records that it was given up. It is what
 * `actions/push` runs, as the GitHub App, in a job that runs neither Claude nor any code of
 * the repository.
 *
 * Usage: node push.ts --data <directory> [--auto-merge keep|disable] [--label <name>]
 *
 * The label is the one that asks for a pull request to be rebased. The run took it off when
 * it began, and it is only put on again here, when the pull request was pushed to meanwhile.
 *
 * It is run in an empty directory, where it makes a repository of its own: nothing a step
 * left in a checkout has a part in what is pushed. The environment names the rest:
 *
 * - `GITHUB_EVENT_PATH`: the file of the event that started the workflow. Which pull request
 *   a resolution is for, and which head it starts from, is read there and never from the
 *   data: the job that wrote the data ran code of the dependencies. The commit of the base
 *   branch it was rebased onto is the one thing the data names, and it is only taken when it
 *   is a commit of that branch.
 * - `GH_TOKEN`: a token of the GitHub App. git asks the GitHub CLI for it.
 * - `GIT_USER_NAME`, `GIT_USER_EMAIL`: the identity the commits of the App carry.
 * - `GITHUB_REPOSITORY`, `GITHUB_SERVER_URL`.
 *
 * The commits that are pushed are made here, from the trees, the authors and the messages of
 * the ones in the data, once verify.ts has let them pass. What the data says in words goes
 * into the comment, as text.
 */
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { at, BUNDLE_FILE, COMMIT, errorMessage, eventPullRequest, gaveUpMarker, gh, git, graphql, listAt, main, notice, print, putLabel, query, readResult, readTask, repositoryOf, RESOLVED_REF, run, sameLabel, shownPath, textAt, warning } from './shared.ts';
import { verifyResolution } from './verify.ts';

import type { CheckNote, CommitFacts, FileNote } from './shared.ts';
import type { Verified } from './verify.ts';

/** A bundle larger than this is not a resolution of a few conflicted files. */
const MAX_BUNDLE_SIZE = 256 * 1024 * 1024;

/** How much of a text the other job wrote is shown in a comment. */
const MAX_NOTE = 1500;

const PULL_REQUEST = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        id
        state
        isCrossRepository
        baseRefName
        baseRef { target { oid } }
        headRefName
        headRefOid
        autoMergeRequest { enabledAt }
        labels(first: 100) { nodes { name } }
      }
    }
  }
`;

const DISABLE_AUTO_MERGE = `
  mutation($id: ID!) {
    disablePullRequestAutoMerge(input: { pullRequestId: $id }) { pullRequest { number } }
  }
`;

/**
 * Text of the other job as a comment may show it: cut to a length, and with nothing in it
 * that would be read as a marker of this plugin or call someone by name.
 */
const plain = (text: string): string => {
  const cut = text.length <= MAX_NOTE ? text : `${text.slice(0, MAX_NOTE)}…`;
  return cut.replaceAll('<!--', '&lt;!--').replaceAll('-->', '--&gt;').replaceAll('@', '@​').trim();
};

/** The same in one cell of a table. */
const cell = (text: string): string => plain(text).replaceAll('|', String.raw`\|`).replaceAll(/\r?\n/g, '<br>');

const code = (text: string): string => `\`${text.replaceAll('`', '\'')}\``;

const checkLines = (checks: CheckNote[]): string[] => {
  return checks.length === 0
    ? []
    : ['', '実行したチェック:', '', ...checks.slice(0, 20).map((check) => `- ${code(plain(check.command).replaceAll(/\s+/g, ' '))}: ${plain(check.result).replaceAll(/\s+/g, ' ')}`)];
};

type About = {
  id: string;
  number: number;
  state: string;
  isCrossRepository: boolean;
  baseRefName: string;
  /** The commit the base branch is at now, or an empty text when the branch is gone. */
  baseOid: string;
  headRefName: string;
  headRefOid: string;
  autoMerge: boolean;
  labels: string[];
};

process.exitCode = await main(() => {
  const { values, positionals } = parseArgs({
    options: {
      'data': { type: 'string' },
      'auto-merge': { type: 'string', default: 'keep' },
      'label': { type: 'string', default: 'rebase' },
    },
    allowPositionals: true,
  });
  const data = values.data ?? '';
  const autoMerge = values['auto-merge'].trim();
  const label = values.label.trim();
  if (0 < positionals.length || data === '' || (autoMerge !== 'keep' && autoMerge !== 'disable')) {
    throw new Error('Usage: node push.ts --data <directory> [--auto-merge keep|disable] [--label <name>]');
  }
  const { number, head } = eventPullRequest();
  const { owner, name, full } = repositoryOf();
  const url = `${process.env['GITHUB_SERVER_URL'] ?? 'https://github.com'}/${full}.git`;

  const read = (): About => {
    const pullRequest = at(query(PULL_REQUEST, { owner, name, number }), 'repository', 'pullRequest');
    return {
      id: textAt(pullRequest, 'id'),
      number,
      state: textAt(pullRequest, 'state'),
      // One that does not say where its branch is counts as one of a fork, and is left alone.
      isCrossRepository: at(pullRequest, 'isCrossRepository') !== false,
      baseRefName: textAt(pullRequest, 'baseRefName'),
      baseOid: textAt(pullRequest, 'baseRef', 'target', 'oid'),
      headRefName: textAt(pullRequest, 'headRefName'),
      headRefOid: textAt(pullRequest, 'headRefOid'),
      autoMerge: typeof at(pullRequest, 'autoMergeRequest', 'enabledAt') === 'string',
      labels: listAt(pullRequest, 'labels', 'nodes').map((entry) => textAt(entry, 'name')),
    };
  };

  const about = read();
  const nothing = (reason: string): number => {
    notice(reason);
    print({ pushed: false, recorded: false, reason });
    return 0;
  };
  if (about.isCrossRepository) {
    return nothing(`#${number} comes from a fork. Nothing is done about it.`);
  }
  if (about.state !== 'OPEN') {
    return nothing(`#${number} is not open any more. Its resolution is dropped.`);
  }
  /**
   * The pull request moved on while the run dealt with it, so what the run has is for a head
   * that is gone. Nothing is done about it, and the label is put on again, which the run took
   * off when it began: that starts a run for the pull request as it is now.
   */
  const again = (reason: string): number => {
    if (label === '') {
      return nothing(reason);
    }
    try {
      putLabel(full, number, label, about.labels.some((entry) => sameLabel(entry, label)));
    } catch (error) {
      warning(`The label "${label}" could not be put on #${number} again: ${errorMessage(error)}`);
      return nothing(reason);
    }
    return nothing(`${reason} The label was put on again, and a new run looks at it.`);
  };
  if (about.headRefOid !== head) {
    return again(`#${number} was pushed to since the label was put on. Its resolution is dropped.`);
  }
  const result = readResult(data);
  if (result?.status === 'stale') {
    // The label is not put on again for it: that the pull request moved is only believed when this job sees it.
    return nothing(`Nothing was tried for #${number}: ${result.reason}`);
  }

  const comment = (lines: string[]): void => {
    gh(['api', '--method', 'POST', `repos/${owner}/${name}/issues/${number}/comments`, '--input', '-', '--silent'], { input: JSON.stringify({ body: lines.join('\n') }) });
  };
  /** Leaves the comment that hands the conflict to a person, with the record that keeps a later run from trying this head again. */
  const giveUp = (reasons: string[], checks: CheckNote[] = []): number => {
    comment([
      `CI では、ベースブランチ（${code(about.baseRefName)}）とのコンフリクトを解消しませんでした。`,
      '',
      '理由:',
      '',
      ...reasons.map((reason) => `- ${reason.replaceAll(/\r?\n/g, '\n  ')}`),
      ...checkLines(checks),
      '',
      '手元で `/pr-rebaser:rebase` を使うか、コンフリクトを解消して push してください。新しいコミットが push されるまで、CI でこの PR の解消をもう一度試すことはありません。',
      ...(label === '' ? [] : [`もう一度試すには、${code(label)} ラベルを貼ってください。`]),
      '',
      gaveUpMarker(head),
    ]);
    print({ pushed: false, recorded: true, reasons });
    return 0;
  };

  if (result === null) {
    return giveUp(['解消のジョブが、結果を残さずに終わりました（失敗、時間切れなど）。ジョブのログを確認してください。']);
  }
  if (result.status === 'gave-up') {
    return giveUp([plain(result.reason) || '理由は記録されていません。'], result.checks);
  }

  const bundle = path.resolve(data, BUNDLE_FILE);
  if (!existsSync(bundle) || MAX_BUNDLE_SIZE < statSync(bundle).size) {
    return giveUp(['解消のジョブの結果に、解消後のコミットが入っていないか、大きすぎます。']);
  }

  // The commit of the base branch the resolution was rebased onto is what the other job says.
  // It names the pull request and the head it started from as well, and those must be the ones of the event.
  const task = readTask(data);
  if (task === null || task.repository !== full || task.pullRequest !== number || task.head !== head) {
    return giveUp(['解消のジョブの結果が、この PR のこの HEAD のものではありません。'], result.checks);
  }
  const { base } = task;
  if (!COMMIT.test(about.baseOid)) {
    return giveUp([`ベースブランチ（${code(about.baseRefName)}）がありません。`], result.checks);
  }

  // A repository of its own, with nothing in it but what is fetched here.
  git(['init', '--quiet']);
  git(['fetch', '--quiet', '--no-tags', url, head, about.baseOid]);
  // The base branch may have moved on since, so the commit need not be its tip. It must be one of
  // its commits, and one the pull request lacks: onto a commit it holds already, nothing is rebased.
  const onBase = run('git', ['fetch', '--quiet', '--no-tags', url, base]).status === 0
    && run('git', ['merge-base', '--is-ancestor', base, about.baseOid]).status === 0
    && run('git', ['merge-base', '--is-ancestor', base, head]).status === 1;
  if (!onBase) {
    return giveUp([`解消の土台にしたコミットが、ベースブランチ（${code(about.baseRefName)}）にありません。`], result.checks);
  }
  /** The resolution in the bundle once it passed every check, or why it is not pushed. */
  const checked = (): Verified | string[] => {
    const heads = git(['bundle', 'list-heads', bundle]).split('\n').filter((line) => line !== '');
    const [only] = heads;
    if (heads.length !== 1 || only === undefined || !new RegExp(`^[0-9a-f]{40} ${RESOLVED_REF}$`).test(only)) {
      return ['解消のジョブの結果が、想定した形をしていません。'];
    }
    // Every object is checked as it comes in: the bundle was written by a job that ran code of the dependencies.
    git(['-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', bundle, `${RESOLVED_REF}:${RESOLVED_REF}`]);
    const found = verifyResolution(base, head, git(['rev-parse', '--verify', `${RESOLVED_REF}^{commit}`]));
    for (const problem of found.problems) {
      warning(problem.text);
    }
    return 0 < found.problems.length ? found.problems.map((problem) => problem.note) : found;
  };
  let verified: Verified | string[];
  try {
    verified = checked();
  } catch (error) {
    // Whatever git cannot read is not pushed: the data is not what a resolution leaves.
    warning(`The resolution could not be checked: ${errorMessage(error)}`);
    verified = ['解消のジョブの結果から、コミットを読み出せませんでした。'];
  }
  if (Array.isArray(verified)) {
    return giveUp(verified, result.checks);
  }

  // The commits that are pushed are made here: the tree, the author and the message of each
  // commit that passed, and nothing else of it. Their committer is the App.
  const committer = {
    GIT_COMMITTER_NAME: process.env['GIT_USER_NAME'] ?? 'pr-rebaser',
    GIT_COMMITTER_EMAIL: process.env['GIT_USER_EMAIL'] ?? 'pr-rebaser@users.noreply.github.com',
  };
  const remake = (commit: CommitFacts, parent: string): string | null => {
    const author = /^(.*) <([^<>]*)> (\d+ [+-]\d{4})$/.exec(commit.author);
    const [, authorName, authorEmail, authorDate] = author ?? [];
    if (authorName === undefined || authorEmail === undefined || authorDate === undefined) {
      return null;
    }
    const made = run('git', ['commit-tree', commit.tree, '-p', parent], {
      input: commit.message,
      env: { ...process.env, ...committer, GIT_AUTHOR_NAME: authorName, GIT_AUTHOR_EMAIL: authorEmail, GIT_AUTHOR_DATE: authorDate },
    });
    const name = made.stdout.trim();
    return made.status === 0 && COMMIT.test(name) ? name : null;
  };
  let pushed = base;
  for (const commit of verified.commits) {
    const made = remake(commit, pushed);
    if (made === null) {
      return giveUp([`解消後のコミット ${commit.commit.slice(0, 7)} を作り直せませんでした（作者の書き方が読めません）。`], result.checks);
    }
    pushed = made;
  }

  const disable = autoMerge === 'disable' && about.autoMerge;
  if (disable) {
    // Before the push: once the branch is pushed, the pull request may merge as soon as its checks pass.
    const answer = graphql(DISABLE_AUTO_MERGE, { id: about.id });
    if (0 < answer.errors.length) {
      warning(`Auto-merge could not be turned off for #${number}: ${answer.errors.join(' / ')}`);
      return giveUp(['解消はできましたが、auto-merge をオフにできなかったため、push しませんでした。'], result.checks);
    }
  }

  const branch = `refs/heads/${about.headRefName}`;
  const push = run('git', ['push', '--quiet', `--force-with-lease=${branch}:${head}`, url, `${pushed}:${branch}`]);
  if (push.status !== 0) {
    warning(`The push to ${about.headRefName} was refused: ${push.stderr.trim()}`);
    if (read().headRefOid !== head) {
      return again(`#${number} was pushed to while its conflict was resolved. The resolution is dropped.`);
    }
    return giveUp(['解消はできましたが、ブランチに push できませんでした（ブランチの保護や、App の権限を確認してください）。'], result.checks);
  }

  const notes = new Map(result.files.map((note: FileNote) => [note.path, note.resolution]));
  comment([
    `CI で、ベースブランチ（${code(about.baseRefName)}）とのコンフリクトを解消し、rebase して push しました。`,
    '',
    ...(verified.conflicts.length === 0
      ? ['途中のコミットだけがコンフリクトしていました。最終的な内容は、機械的にマージした結果と同じです。']
      : [
          '| コンフリクトしたファイル | どう解消したか |',
          '|--------------------------|----------------|',
          ...verified.conflicts.map((file) => `| ${code(shownPath(file)).replaceAll('|', String.raw`\|`)} | ${cell(notes.get(file) ?? '')} |`),
          '',
          '解消で内容が変わったのは、上のファイルだけです。それ以外は、機械的にマージした結果と同じであることを確かめています。',
        ]),
    ...checkLines(result.checks),
    '',
    ...(disable ? ['**auto-merge をオフにしました。** 解消の内容を確認して、問題なければオンにし直してください。'] : []),
    ...(!disable && about.autoMerge
      ? ['auto-merge はオンのままです。チェックが通れば、このままマージされます。解消の内容を先に確認したい場合は、auto-merge をオフにしてください。']
      : []),
  ]);
  print({ pushed: true, pullRequest: number, branch: about.headRefName, head: pushed, commits: verified.commits.length });
  return 0;
});
