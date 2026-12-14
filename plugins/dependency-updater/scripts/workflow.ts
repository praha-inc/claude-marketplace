/**
 * What a job of GitHub Actions needs around the step that runs Claude, for the actions of
 * this plugin (`actions/update`, `actions/fix` and `actions/publish`). Nothing on GitHub is
 * changed.
 *
 * Usage: node workflow.ts update [--base <branch>] [--allowed-tools <tools>]
 *        node workflow.ts fix [--pull-request <number or branch>] [--allowed-tools <tools>]
 *        node workflow.ts about [--pull-request <number or branch>]
 *
 * - `update` gets the checkout ready for the `update` skill, and gives the step that runs
 *   Claude its prompt and its arguments as the outputs `prompt` and `claude-args`.
 * - `fix` reads from the event which pull request the run is about, and asks state.ts
 *   whether there is anything to do about it. The outputs are `run` (`true` or `false`),
 *   `reason`, `pull-request`, and for a run `prompt` and `claude-args`.
 * - `about` names the pull request of the event as the output `pull-request`, for the job
 *   that publishes: empty for an event that is none of a pull request, which is a run of
 *   the `update` skill.
 *
 * The settings Claude needs are written to the environment of the steps that follow. One
 * that the job has set already is left as it is.
 *
 * `--allowed-tools` adds to the tools Claude may use: the package manager of the repository
 * and whatever its scripts are started with, as `--allowedTools` of Claude Code takes them,
 * such as `Bash(pnpm:*)`.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { currentRepository, git, isRecord, main, print, run, setOutput } from './shared.ts';

const USAGE = 'Usage: node workflow.ts update | fix | about [--base <branch>] [--pull-request <number or branch>] [--allowed-tools <tools>]';

/** The tools the skills and their agents need whatever the repository is. */
const TOOLS = ['Skill', 'Agent', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash(node:*)', 'Bash(git:*)'];

/**
 * What Claude may not use in a job. The environment of a process holds the token of the
 * step. And nothing is later in a job: work that is put off is never finished.
 */
const DISALLOWED = ['Read(//proc/**)', 'Workflow', 'ScheduleWakeup', 'CronCreate'];

/**
 * The environment of the step that runs Claude. The session ends with its turn, so nothing
 * may be left in the background, and a command of the repository takes longer than the two
 * minutes Claude Code gives one.
 */
const SETTINGS: Record<string, string> = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  BASH_DEFAULT_TIMEOUT_MS: '900000',
  BASH_MAX_TIMEOUT_MS: '900000',
};

/** A branch as it may be put into a prompt, which Claude turns into a command. */
const PLAIN_BRANCH = /^[\w][\w./-]*$/;

/** Appends a value to a file of GitHub Actions, in the form that keeps its lines. */
const append = (variable: string, name: string, value: string): void => {
  const file = process.env[variable];
  if (file === undefined || file === '') {
    return;
  }
  const delimiter = `dependency-updater-${randomUUID()}`;
  appendFileSync(file, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
};

const setEnvironment = (name: string, value: string): void => append('GITHUB_ENV', name, value);

const applySettings = (): void => {
  for (const [name, value] of Object.entries(SETTINGS)) {
    if ((process.env[name] ?? '') === '') {
      setEnvironment(name, value);
    }
  }
};

/** The arguments of Claude Code, one on a line, as `claude_args` of the action takes them. */
const claudeArgs = (extra: string, first: string[] = []): string => {
  if (/["\\\r\n]/.test(extra)) {
    throw new Error('The allowed tools may hold neither a quote, a backslash nor a line break. Name them on one line, separated by commas.');
  }
  const tools = [...TOOLS, ...extra.split(',').map((tool) => tool.trim()).filter((tool) => tool !== '')];
  const plugin = path.resolve(import.meta.dirname, '..');
  if (plugin.includes('"')) {
    throw new Error(`The plugin lies in ${plugin}, a path that cannot be handed to Claude Code.`);
  }
  return [
    ...first,
    `--plugin-dir "${plugin}"`,
    `--allowedTools "${tools.join(',')}"`,
    `--disallowedTools "${DISALLOWED.join(',')}"`,
  ].join('\n');
};

/**
 * Points origin/HEAD at the base branch, which actions/checkout does not create and the
 * review of a fix compares with. The commits of a run are built on the commit it began on,
 * so a checkout without its history is refused here, before Claude is started.
 */
const prepareCheckout = (base: string): void => {
  if (git(['rev-parse', '--is-shallow-repository']) === 'true') {
    throw new Error('The checkout holds only a part of the history. Check the repository out with all of it: `fetch-depth: 0` of actions/checkout.');
  }
  if (run('git', ['check-ref-format', '--branch', base]).status !== 0 || run('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`]).status !== 0) {
    throw new Error(`The checkout has no branch origin/${base}, which is the base branch.`);
  }
  git(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${base}`]);
};

type About
  = | { kind: 'update' }
    | { kind: 'fix'; pullRequest: string; comment: string }
    | { kind: 'none'; reason: string };

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * What the event that started the workflow is about: a pull request, when a comment was
 * left on one or the checks of one completed. It is read from the event and never from the
 * data of a run, which a job that ran code of the dependencies wrote.
 */
const aboutOf = (named: string | undefined): About => {
  if (named !== undefined && named !== '') {
    return { kind: 'fix', pullRequest: named, comment: '' };
  }
  const file = process.env['GITHUB_EVENT_PATH'] ?? '';
  const parsed: unknown = file === '' ? {} : JSON.parse(readFileSync(file, 'utf8'));
  const event = isRecord(parsed) ? parsed : {};
  switch (process.env['GITHUB_EVENT_NAME']) {
    case 'issue_comment': {
      const issue = isRecord(event['issue']) ? event['issue'] : {};
      const comment = isRecord(event['comment']) ? event['comment'] : {};
      const author = isRecord(comment['user']) ? comment['user'] : {};
      if (!isRecord(issue['pull_request']) || typeof issue['number'] !== 'number') {
        return { kind: 'none', reason: 'The comment was not left on a pull request.' };
      }
      // Also the comments of this plugin itself, which would otherwise answer one another.
      if (author['type'] === 'Bot') {
        return { kind: 'none', reason: 'The comment was left by a bot, and only a person is listened to.' };
      }
      return { kind: 'fix', pullRequest: String(issue['number']), comment: textOf(comment['body']) };
    }
    case 'workflow_run': {
      const completed = isRecord(event['workflow_run']) ? event['workflow_run'] : {};
      const from = isRecord(completed['head_repository']) ? completed['head_repository'] : {};
      const branch = textOf(completed['head_branch']);
      if (from['full_name'] !== process.env['GITHUB_REPOSITORY']) {
        return { kind: 'none', reason: 'The workflow that completed ran for a branch of another repository.' };
      }
      if (!PLAIN_BRANCH.test(branch)) {
        return { kind: 'none', reason: 'The workflow that completed ran for a branch whose name is not one this plugin gives.' };
      }
      // Whatever started that workflow: one that runs on a push to the branch gives the pull
      // request a check as well, and state.ts finds the open pull request of the branch.
      return { kind: 'fix', pullRequest: branch, comment: '' };
    }
    default: {
      return { kind: 'update' };
    }
  }
};

const update = (base: string | undefined, tools: string): number => {
  const repository = currentRepository();
  prepareCheckout(base ?? repository.defaultBranch);
  applySettings();
  const prompt = [
    `Update the dependencies of ${repository.name} with the dependency-updater:update skill.`,
    ...(base === undefined ? [] : [`Its arguments: --base ${base}`]),
  ].join('\n');
  append('GITHUB_OUTPUT', 'prompt', prompt);
  append('GITHUB_OUTPUT', 'claude-args', claudeArgs(tools));
  print({ prepared: 'update', base: base ?? repository.defaultBranch });
  return 0;
};

const fix = (named: string | undefined, tools: string): number => {
  const about = aboutOf(named);
  if (about.kind === 'update') {
    throw new Error('The event that started the workflow names no pull request: it is neither a comment nor a workflow that completed. Give the action one with `pull-request`.');
  }
  if (about.kind === 'none') {
    setOutput('run', 'false');
    setOutput('reason', about.reason);
    print({ decision: 'stop', reason: about.reason });
    return 0;
  }
  setOutput('pull-request', about.pullRequest);

  // The comment goes to the script in the environment, and never into a command.
  const environment = { ...process.env, DEPENDENCY_UPDATER_COMMENT: about.comment };
  const state = run(process.execPath, [path.join(import.meta.dirname, 'state.ts'), about.pullRequest, '--check'], { env: environment });
  process.stdout.write(state.stdout);
  process.stderr.write(state.stderr);
  if (state.status !== 0) {
    return state.status;
  }
  const judged: unknown = JSON.parse(state.stdout);
  if (!isRecord(judged) || judged['decision'] === 'stop') {
    return 0;
  }

  const repository = currentRepository();
  prepareCheckout(repository.defaultBranch);
  applySettings();
  // The skill reads the state again when Claude runs it, and the comment with it.
  setEnvironment('DEPENDENCY_UPDATER_COMMENT', about.comment);
  const prompt = [
    `A dependency update pull request of ${repository.name} needs work. Deal with it with the dependency-updater:fix skill.`,
    `Its arguments: ${about.pullRequest}`,
  ].join('\n');
  append('GITHUB_OUTPUT', 'prompt', prompt);
  // The action that runs Claude leaves the mode out once it is told which bots it may run for.
  append('GITHUB_OUTPUT', 'claude-args', claudeArgs(tools, ['--permission-mode auto']));
  return 0;
};

process.exitCode = await main(() => {
  const { values, positionals } = parseArgs({
    options: {
      'base': { type: 'string' },
      'pull-request': { type: 'string' },
      'allowed-tools': { type: 'string', default: '' },
    },
    allowPositionals: true,
  });
  const [command] = positionals;
  if (1 < positionals.length) {
    throw new Error(USAGE);
  }
  const base = (values.base ?? '').trim() || undefined;
  const named = (values['pull-request'] ?? '').trim() || undefined;
  switch (command) {
    case 'update': {
      return update(base, values['allowed-tools']);
    }
    case 'fix': {
      return fix(named, values['allowed-tools']);
    }
    case 'about': {
      const about = aboutOf(named);
      if (about.kind === 'none') {
        throw new Error(about.reason);
      }
      setOutput('pull-request', about.kind === 'fix' ? about.pullRequest : '');
      print({ about: about.kind, ...(about.kind === 'fix' ? { pullRequest: about.pullRequest } : {}) });
      return 0;
    }
    default: {
      throw new Error(USAGE);
    }
  }
});
