/**
 * Checks a resolution before it is pushed: the commits someone made of a pull request that
 * conflicts with its base branch. result.ts runs it in the job that resolves, so that Claude
 * hears what is wrong while it can still act on it, and push.ts runs it again in the job
 * that pushes, which believes nothing the first job wrote.
 *
 * What it allows a resolution to change is the content of the files that conflict in a
 * mechanical merge, outside `.github/`. Whether that content is right it cannot tell.
 */
import { commitFacts, commitsBetween, differingPaths, hasConflictMarkers, isGithubFile, mechanicalMerge, run, shownPath } from './shared.ts';

import type { CommitFacts } from './shared.ts';

/** Something that keeps a resolution from being pushed: in English for the log, in Japanese for the pull request. */
export type Problem = {
  text: string;
  note: string;
};

export type Verified = {
  problems: Problem[];
  /** The files that conflict in a mechanical merge. */
  conflicts: string[];
  /** The commits of the resolution, oldest first. */
  commits: CommitFacts[];
};

const listed = (files: string[]): string => {
  const shown = files.slice(0, 10).map((file) => `\`${shownPath(file)}\``).join(', ');
  return files.length <= 10 ? shown : `${shown}, … (${files.length})`;
};

/** The paths a commit changes against its one parent. */
const changedBy = (commit: CommitFacts, cwd?: string): string[] => {
  const [parent] = commit.parents;
  return parent === undefined ? [] : differingPaths(parent, commit.commit, cwd);
};

/**
 * Checks the commits from `base` to `tip` as a resolution of the pull request whose head is
 * `head`. All three must be in the repository at `cwd`.
 */
export const verifyResolution = (base: string, head: string, tip: string, cwd?: string): Verified => {
  const merged = mechanicalMerge(base, head, cwd);
  const conflicts = new Set(merged.conflicts);
  const problems: Problem[] = [];
  const verified = (commits: CommitFacts[] = []): Verified => ({ problems, conflicts: merged.conflicts, commits });

  const github = merged.conflicts.filter((file) => isGithubFile(file));
  if (0 < github.length) {
    problems.push({
      text: `Files under .github/ conflict, and a resolution may not change them: ${listed(github)}`,
      note: `\`.github/\` 配下のファイルがコンフリクトしています（${listed(github)}）。ワークフローは push された時点で動くため、CI では解消しません。`,
    });
  }

  if (run('git', ['merge-base', '--is-ancestor', base, tip], { cwd }).status !== 0) {
    problems.push({
      text: `The resolved commits are not built on the base commit ${base}.`,
      note: '解消後のコミットが、ベースブランチの先頭の上に載っていません。',
    });
    return verified();
  }

  const commits = commitsBetween(base, tip, cwd).map((commit) => commitFacts(commit, cwd));
  if (commits.length === 0) {
    problems.push({
      text: 'The resolution holds no commit: nothing of the pull request is left on the base branch.',
      note: '解消後に、PR のコミットが1つも残っていません。',
    });
    return verified(commits);
  }
  if (commits.some((commit) => commit.parents.length !== 1)) {
    problems.push({
      text: 'The resolved commits hold a merge commit. A rebase leaves none.',
      note: '解消後のコミットに、マージコミットが含まれています。',
    });
    return verified(commits);
  }

  // Each commit of the resolution is one of the pull request, in the same order. One of the
  // pull request may be missing, when it became empty, but none may be added.
  const originals = commitsBetween(base, head, cwd).map((commit) => commitFacts(commit, cwd)).filter((commit) => commit.parents.length === 1);
  let next = 0;
  for (const commit of commits) {
    let found = -1;
    for (let index = next; index < originals.length; index += 1) {
      const original = originals[index];
      if (original !== undefined && original.author === commit.author && original.message === commit.message) {
        found = index;
        break;
      }
    }
    const original = originals[found];
    if (original === undefined) {
      problems.push({
        text: `The commit ${commit.commit} is none of the pull request: its author, its date or its message differ, or the commits are in another order.`,
        note: `解消後のコミット ${commit.commit.slice(0, 7)} が、元の PR のコミットと一致しません（作者、作成日時、メッセージ、順序のいずれかが違います）。`,
      });
      break;
    }
    next = found + 1;
    const allowed = new Set(changedBy(original, cwd));
    const extra = changedBy(commit, cwd).filter((file) => !allowed.has(file) && !conflicts.has(file));
    if (0 < extra.length) {
      problems.push({
        text: `The commit ${commit.commit} changes files its commit of the pull request does not change: ${listed(extra)}`,
        note: `解消後のコミット ${commit.commit.slice(0, 7)} が、元のコミットが変えていないファイルを変えています（${listed(extra)}）。`,
      });
      break;
    }
  }

  const outside = differingPaths(merged.tree, tip, cwd).filter((file) => !conflicts.has(file));
  if (0 < outside.length) {
    problems.push({
      text: `Files that do not conflict differ from the mechanical merge: ${listed(outside)}. A resolution may only change the files that conflict.`,
      note: `コンフリクトしていないファイルが、機械的なマージの結果と違います（${listed(outside)}）。CI での解消が変えてよいのは、コンフリクトしたファイルだけです。`,
    });
  }

  const marked = merged.conflicts.filter((file) => {
    const content = run('git', ['cat-file', 'blob', `${tip}:${file}`], { cwd });
    // A file the resolution removed, or that is no file any more, holds no marker.
    return content.status === 0 && hasConflictMarkers(content.stdout);
  });
  if (0 < marked.length) {
    problems.push({
      text: `Markers of a conflict are left in: ${listed(marked)}`,
      note: `コンフリクトのマーカーが残っています（${listed(marked)}）。`,
    });
  }

  return verified(commits);
};
