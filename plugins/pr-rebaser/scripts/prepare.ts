/**
 * Gets a job ready to resolve the conflict of one pull request, and decides whether Claude
 * is started for it at all. It is what `actions/resolve` runs, before anything of the pull
 * request is installed or run.
 *
 * Usage: node prepare.ts [--allowed-tools <tools>]
 *
 * The environment names what `actions/rebase` chose, so that nothing of it is part of a command:
 *
 * - `PULL_REQUEST`: the number of the pull request.
 * - `HEAD`: the commit of its head, which the job has checked out.
 * - `BASE`: the commit of its base branch to rebase onto.
 * - `GH_TOKEN`: the token of the job, which only reads.
 *
 * The outputs are `run` (`true` or `false`), `reason` when Claude is not started, and for a
 * run `prompt` and `claude-args`. What is decided here without Claude is written to the data
 * directory as a result, for the job that pushes.
 */
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { at, COMMIT, DATA_DIRECTORY, git, isGithubFile, main, MAX_CONFLICTED_FILES, mechanicalMerge, print, query, repositoryOf, run, setEnvironment, setOutput, textAt, writeJson, writeResult } from './shared.ts';

import type { Task } from './shared.ts';

/** The tools the skill needs whatever the repository is. `gh` only reads the pull request: the job holds no token that writes. */
const TOOLS = ['Skill', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash(node:*)', 'Bash(git:*)', 'Bash(gh pr view:*)'];

/**
 * What Claude may not use in a job. The environment of a process holds the credentials of
 * the step. And nothing is later in a job: work that is put off is never finished.
 */
const DISALLOWED = ['Read(//proc/**)', 'Workflow', 'ScheduleWakeup', 'CronCreate'];

/**
 * The environment of the step that runs Claude. The session ends with its turn, so nothing
 * may be left in the background, and a check of the repository takes longer than the two
 * minutes Claude Code gives a command.
 */
const SETTINGS: Record<string, string> = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  BASH_DEFAULT_TIMEOUT_MS: '900000',
  BASH_MAX_TIMEOUT_MS: '900000',
};

const PULL_REQUEST = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        state
        isCrossRepository
        headRefOid
        baseRef { target { oid } }
      }
    }
  }
`;

/** The arguments of Claude Code, one on a line, as the action that runs Claude takes them. */
const claudeArgs = (extra: string): string => {
  if (/["\\\r\n]/.test(extra)) {
    throw new Error('The allowed tools may hold neither a quote, a backslash nor a line break. Name them on one line, separated by commas.');
  }
  const tools = [...TOOLS, ...extra.split(',').map((tool) => tool.trim()).filter((tool) => tool !== '')];
  const plugin = path.resolve(import.meta.dirname, '..');
  if (plugin.includes('"')) {
    throw new Error(`The plugin lies in ${plugin}, a path that cannot be handed to Claude Code.`);
  }
  return [
    `--plugin-dir "${plugin}"`,
    `--allowedTools "${tools.join(',')}"`,
    `--disallowedTools "${DISALLOWED.join(',')}"`,
  ].join('\n');
};

process.exitCode = await main(() => {
  const { values, positionals } = parseArgs({
    options: { 'allowed-tools': { type: 'string', default: '' } },
    allowPositionals: true,
  });
  if (0 < positionals.length) {
    throw new Error('Usage: node prepare.ts [--allowed-tools <tools>]');
  }
  const number = Number(process.env['PULL_REQUEST'] ?? '');
  const head = process.env['HEAD'] ?? '';
  const base = process.env['BASE'] ?? '';
  if (!Number.isInteger(number) || number <= 0 || !COMMIT.test(head) || !COMMIT.test(base)) {
    throw new Error('Give the action what actions/rebase chose: `pull-request`, a number, and `head` and `base`, two commits.');
  }
  const args = claudeArgs(values['allowed-tools']);
  const repository = repositoryOf();
  const root = git(['rev-parse', '--show-toplevel']);
  const directory = path.join(root, DATA_DIRECTORY);
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });

  const stop = (reason: string): number => {
    setOutput('run', 'false');
    setOutput('reason', reason);
    print({ run: false, reason });
    return 0;
  };
  /** Nothing is tried and nothing is recorded: the next run looks at the pull request again. */
  const stale = (reason: string): number => {
    writeResult(directory, { status: 'stale', reason });
    return stop(reason);
  };

  const data = query(PULL_REQUEST, { owner: repository.owner, name: repository.name, number });
  const pullRequest = at(data, 'repository', 'pullRequest');
  // Before anything of the pull request runs: a branch of a fork is code of someone who cannot
  // write to the repository, and this job holds the credentials of Claude.
  if (at(pullRequest, 'isCrossRepository') !== false) {
    writeResult(directory, { status: 'stale', reason: `#${number} comes from a fork.` });
    throw new Error(`#${number} comes from a fork, or GitHub did not say where it comes from. This plugin resolves no conflict of a fork: actions/rebase chooses none, so check what the workflow passes on.`);
  }
  if (git(['rev-parse', 'HEAD'], root) !== head) {
    writeResult(directory, { status: 'stale', reason: 'The job has another commit checked out than the head of the pull request.' });
    throw new Error(`The job has another commit checked out than ${head}, the head actions/rebase chose. Check it out with \`ref\` of actions/checkout.`);
  }
  if (textAt(pullRequest, 'state') !== 'OPEN') {
    return stale(`#${number} is not open any more.`);
  }
  if (textAt(pullRequest, 'headRefOid') !== head) {
    return stale(`#${number} was pushed to since it was chosen.`);
  }
  if (textAt(pullRequest, 'baseRef', 'target', 'oid') !== base) {
    return stale(`The base branch of #${number} moved since it was chosen.`);
  }

  if (git(['rev-parse', '--is-shallow-repository'], root) === 'true') {
    throw new Error('The checkout holds only a part of the history. Check the repository out with all of it: `fetch-depth: 0` of actions/checkout.');
  }
  if (run('git', ['cat-file', '-e', `${base}^{commit}`], { cwd: root }).status !== 0) {
    // The checkout keeps no credential, so git asks the GitHub CLI for the token of the job.
    git(['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'fetch', '--quiet', '--no-tags', 'origin', base], root);
  }

  const merged = mechanicalMerge(base, head, root);
  const task: Task = { tool: 'pr-rebaser', repository: repository.full, pullRequest: number, head, base, conflicts: merged.conflicts };
  writeJson(path.join(directory, 'task.json'), task);

  const github = merged.conflicts.filter((file) => isGithubFile(file));
  if (0 < github.length) {
    // In Japanese: the reason goes into the comment on the pull request.
    const reason = `\`.github/\` 配下のファイルがコンフリクトしています（${github.map((file) => `\`${file}\``).join('、')}）。ワークフローは push された時点で動くため、CI では解消しません。`;
    writeResult(directory, { status: 'gave-up', reason, checks: [] });
    return stop('Files under .github/ conflict, which is left to a person.');
  }
  if (MAX_CONFLICTED_FILES < merged.conflicts.length) {
    const reason = `コンフリクトしたファイルが ${merged.conflicts.length} 個あります。CI で解消するのは ${MAX_CONFLICTED_FILES} 個までです。`;
    writeResult(directory, { status: 'gave-up', reason, checks: [] });
    return stop(`${merged.conflicts.length} files conflict, which is more than ${MAX_CONFLICTED_FILES} and left to a person.`);
  }

  // The commits a rebase makes need a committer. The job that pushes makes them anew, as the GitHub App.
  git(['config', 'user.name', 'pr-rebaser'], root);
  git(['config', 'user.email', 'pr-rebaser@localhost'], root);
  for (const [name, value] of Object.entries(SETTINGS)) {
    if ((process.env[name] ?? '') === '') {
      setEnvironment(name, value);
    }
  }
  setOutput('run', 'true');
  setOutput('prompt', [
    `The pull request #${number} of ${repository.full} conflicts with its base branch. Resolve the conflict with the pr-rebaser:rebase skill.`,
    'Its arguments: --ci',
  ].join('\n'));
  setOutput('claude-args', args);
  print({ run: true, pullRequest: number, head, base, conflicts: merged.conflicts });
  return 0;
});
