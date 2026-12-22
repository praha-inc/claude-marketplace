/**
 * What the `rebase` skill uses in a job of GitHub Actions, where it pushes nothing: it reads
 * what it is asked to resolve, and leaves its result for the job that pushes.
 *
 * Usage: node result.ts task
 *        node result.ts resolved --notes <file>
 *        node result.ts gave-up --notes <file>
 *
 * - `task` prints what prepare.ts wrote: the pull request, the commit of its head, the commit
 *   of the base branch to rebase onto, and the files that conflict.
 * - `resolved` takes the commit that is checked out as the resolution. It is run in the
 *   worktree worktree.ts made, where the rebase was done, and not in the checkout of the
 *   job. It checks the commit the way the job that pushes will, and prints the problems
 *   instead of saving when there are any. The notes are a JSON file in that worktree:
 *   `files`, with a `path` and a `resolution` for each file that conflicted, and `checks`,
 *   with a `command` and a `result` for each check that was run. The file is removed once
 *   it is read, so that it is no part of anything.
 * - `gave-up` records that the conflict is left to a person. The notes hold a `reason`, and
 *   `checks` as above.
 *
 * The result goes to the data directory, which prepare.ts made in the temporary directory of
 * the runner, outside the checkout: `result.json`, and for a resolution `resolved.bundle` with
 * its commits.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { BUNDLE_FILE, checkNotes, dataDirectory, fileNotes, git, isRecord, isTask, main, print, readJson, RESOLVED_REF, writeResult } from './shared.ts';
import { verifyResolution } from './verify.ts';

import type { Task } from './shared.ts';

const USAGE = 'Usage: node result.ts task | resolved --notes <file> | gave-up --notes <file>';

const readTask = (directory: string): Task => {
  const task = readJson(path.join(directory, 'task.json'));
  if (!isTask(task)) {
    throw new Error(`There is no task in ${directory}. This script is for a job that actions/resolve prepared.`);
  }
  return task;
};

/** The notes in a file of the working tree the script is run in, which is removed once they are read. */
const readNotes = (root: string, named: string | undefined): Record<string, unknown> => {
  if (named === undefined || named === '') {
    throw new Error(`Name the file that holds the notes. ${USAGE}`);
  }
  const file = path.resolve(named);
  const relative = path.relative(root, file);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative) || !existsSync(file)) {
    throw new Error(`There is no file ${named} in ${root}. Write the notes to a file at the root of the working tree you run this in, and name it.`);
  }
  let notes: unknown;
  try {
    notes = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`${named} does not hold JSON. Write the notes again.`);
  }
  if (!isRecord(notes)) {
    throw new Error(`${named} does not hold a JSON object. Write the notes again.`);
  }
  rmSync(file, { force: true });
  return notes;
};

process.exitCode = await main(() => {
  const { values, positionals } = parseArgs({ options: { notes: { type: 'string' } }, allowPositionals: true });
  const [command, ...rest] = positionals;
  if (0 < rest.length) {
    throw new Error(USAGE);
  }
  const root = git(['rev-parse', '--show-toplevel']);
  const directory = dataDirectory();
  const task = readTask(directory);
  const bundle = path.join(directory, BUNDLE_FILE);

  switch (command) {
    case 'task': {
      print({
        pullRequest: task.pullRequest,
        head: task.head,
        base: task.base,
        conflicts: task.conflicts,
        note: 0 < task.conflicts.length
          ? 'Only the files under `conflicts` may end up different from what git merges on its own.'
          : 'No file conflicts when the head is merged as a whole, so a commit in between does. Every file must end up as git merges it on its own.',
      });
      return 0;
    }
    case 'resolved': {
      // The checkout of the job is not where the rebase is done: the action that runs Claude changed files there.
      if (git(['rev-parse', '--path-format=absolute', '--git-dir'], root) === git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root)) {
        throw new Error('This is the checkout of the job, and the rebase is done in a worktree of its own. Make it with worktree.ts, rebase there, and run this there.');
      }
      const notes = readNotes(root, values.notes);
      if (['rebase-merge', 'rebase-apply'].some((name) => existsSync(git(['rev-parse', '--git-path', name], root)))) {
        throw new Error('A rebase is still going on. Finish it, or abort it and record that you gave up.');
      }
      // A submodule counts when it is at another commit, and not for what running the project left inside it.
      if (git(['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=dirty'], root) !== '') {
        throw new Error('Files that git tracks have changes that are not committed. A resolution is what is committed: amend the commit they belong to, or restore them. For a submodule at another commit than the branch names now, run worktree.ts again.');
      }
      const tip = git(['rev-parse', 'HEAD'], root);
      if (tip === task.head) {
        throw new Error('The commit that is checked out is the head of the pull request as it was: nothing was rebased.');
      }
      const verified = verifyResolution(task.base, task.head, tip, root);
      if (0 < verified.problems.length) {
        print({ saved: false, problems: verified.problems.map((problem) => problem.text) });
        return 1;
      }
      const files = fileNotes(notes['files']).filter((note) => verified.conflicts.includes(note.path));
      const missing = verified.conflicts.filter((file) => !files.some((note) => note.path === file));
      if (0 < missing.length) {
        print({ saved: false, problems: [`The notes say nothing about how these files were resolved: ${missing.join(', ')}. Name each under \`files\`, with a \`resolution\`.`] });
        return 1;
      }
      mkdirSync(directory, { recursive: true });
      rmSync(bundle, { force: true });
      git(['update-ref', RESOLVED_REF, tip], root);
      git(['bundle', 'create', bundle, RESOLVED_REF, `^${task.base}`], root);
      writeResult(directory, { status: 'resolved', head: tip, files, checks: checkNotes(notes['checks']) });
      print({ saved: true, status: 'resolved', head: tip, commits: verified.commits.length });
      return 0;
    }
    case 'gave-up': {
      const notes = readNotes(root, values.notes);
      const reason = typeof notes['reason'] === 'string' ? notes['reason'].trim() : '';
      if (reason === '') {
        throw new Error('The notes hold no `reason`. Say why the conflict is left to a person.');
      }
      rmSync(bundle, { force: true });
      writeResult(directory, { status: 'gave-up', reason, checks: checkNotes(notes['checks']) });
      print({ saved: true, status: 'gave-up' });
      return 0;
    }
    default: {
      throw new Error(USAGE);
    }
  }
});
