/**
 * Creates the git worktree the `rebase` skill resolves a conflict in, in a job of GitHub
 * Actions. The checkout of the job is left as it is: the action that runs Claude replaces
 * the files of Claude's configuration there with the ones of the base branch, so it holds
 * changes that are not committed, and no rebase starts on those.
 *
 * Usage: node worktree.ts
 *
 * The worktree is `.claude/worktrees/rebase-<number>` in the checkout, at the head of the
 * pull request the task names. A new worktree only holds what is committed, so it is given
 * two more things:
 *
 * - The submodules the checkout has, checked out from the checkout and not from their
 *   remote, which may need a credential the job does not keep.
 * - A copy of the files the environment variable PR_REBASER_COPY names, one on a line, as
 *   paths from the root of the repository: files that git ignores and the checks of the
 *   project read, such as an `.env`. The code of the pull request runs next to the copy:
 *   never name a file that holds a secret.
 *
 * Run again for a worktree that is there, it checks the submodules out at the commits the
 * worktree names now, which a rebase may have moved, and changes nothing else. It prints
 * JSON with the `worktree`.
 */
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { dataDirectory, errorMessage, git, main, print, readTask, run } from './shared.ts';

const USAGE = 'Usage: node worktree.ts';

/** Where the worktrees are, from the root of the checkout: the place the skill uses outside a job as well. */
const WORKTREES_DIRECTORY = path.join('.claude', 'worktrees');

/** The checkout the job made, also when this is run inside a worktree of it. */
const checkoutRoot = (): string => {
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return path.basename(common) === '.git' ? path.dirname(common) : git(['rev-parse', '--show-toplevel']);
};

/** The submodules a tree declares, as its `.gitmodules` file names them. */
const declaredSubmodules = (tree: string): { name: string; path: string }[] => {
  if (!existsSync(path.join(tree, '.gitmodules'))) {
    return [];
  }
  // Each entry is a key, a line break and its value, and ends with NUL. Nothing is printed when no submodule is declared.
  const listed = run('git', ['config', '--file', '.gitmodules', '--null', '--get-regexp', String.raw`^submodule\..*\.path$`], { cwd: tree });
  return listed.stdout.split('\0').flatMap((entry) => {
    const end = entry.indexOf('\n');
    if (end === -1) {
      return [];
    }
    return [{ name: entry.slice('submodule.'.length, end - '.path'.length), path: entry.slice(end + 1) }];
  });
};

/**
 * Checks out, in a worktree, the submodules that the checkout it belongs to has checked
 * out, and returns the paths of the ones that could not be: git leaves the submodules of a
 * new worktree empty. Each is cloned from the checkout, on this machine, so that nothing
 * is asked of the remote it comes from.
 */
const checkOutSubmodules = (checkout: string, worktree: string): string[] => {
  const missing: string[] = [];
  for (const submodule of declaredSubmodules(worktree)) {
    const source = path.join(checkout, submodule.path);
    // Only what the commit itself holds as a submodule: the file that declares them can name any path.
    const entry = run('git', ['ls-files', '--stage', '-z', '--', `:(literal)${submodule.path}`], { cwd: worktree });
    const held = entry.stdout.startsWith('160000 ') && entry.stdout.endsWith(`\t${submodule.path}\0`) && entry.stdout.indexOf('\0') === entry.stdout.length - 1;
    if (!held || !existsSync(path.join(source, '.git'))) {
      continue;
    }
    // Set for this command only, after whatever the environment already sets this way: the
    // address of the submodule in the configuration of the repository stays as it is.
    const first = Number(process.env['GIT_CONFIG_COUNT'] ?? '0') || 0;
    const updated = run('git', ['submodule', 'update', '--init', '--', submodule.path], {
      cwd: worktree,
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: String(first + 2),
        [`GIT_CONFIG_KEY_${first}`]: `submodule.${submodule.name}.url`,
        [`GIT_CONFIG_VALUE_${first}`]: source,
        // git does not clone a submodule from a path unless it is told that it may.
        [`GIT_CONFIG_KEY_${first + 1}`]: 'protocol.file.allow',
        [`GIT_CONFIG_VALUE_${first + 1}`]: 'always',
      },
    });
    if (updated.status === 0) {
      const nested = checkOutSubmodules(source, path.join(worktree, submodule.path));
      missing.push(...nested.map((inner) => `${submodule.path}/${inner}`));
    } else {
      // For example when the worktree is at a commit of the submodule the checkout does not have.
      // What the attempt left in the directory is removed: a submodule at another commit would count as a change of the worktree.
      const target = path.join(worktree, submodule.path);
      rmSync(target, { recursive: true, force: true });
      mkdirSync(target, { recursive: true });
      missing.push(submodule.path);
    }
  }
  return missing;
};

/** A path from the root of a repository, written the one way there is, or null when it does not stay inside the repository. */
const pathWithin = (file: string): string | null => {
  if (file === '' || file.includes('\0') || path.isAbsolute(file)) {
    return null;
  }
  const normal = path.normalize(file);
  return normal === '.' || normal === '..' || normal.startsWith(`..${path.sep}`) ? null : normal;
};

/** Whether a directory is another one or lies inside it. Both are given as they are once every link is followed. */
const isInside = (parent: string, child: string): boolean => {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/**
 * Copies a file the checkout has to the same place in the worktree, and returns why when it
 * does not. Only a file that git ignores in the worktree is copied: any other would count
 * as a change of the worktree, and one the commit holds is there already. Nothing is read
 * from outside the checkout or written outside the worktree.
 */
const copyIgnoredFile = (checkout: string, worktree: string, file: string): string | null => {
  try {
    const source = path.join(checkout, file);
    const found = lstatSync(source, { throwIfNoEntry: false });
    if (found === undefined) {
      return 'The checkout has no such file.';
    }
    // Not a symbolic link either: what it points to is not what was named.
    if (!found.isFile()) {
      return 'It is not a regular file in the checkout.';
    }
    if (!isInside(realpathSync(checkout), realpathSync(path.dirname(source)))) {
      return 'It lies outside the checkout, behind a symbolic link.';
    }
    // Asked with `./` in front: git takes the name as it is and not as a pattern.
    const ignored = run('git', ['check-ignore', '--quiet', '--', `./${file}`], { cwd: worktree });
    if (ignored.status === 1) {
      return 'git does not ignore it at the commit of the worktree, where it would count as a change.';
    }
    if (ignored.status !== 0) {
      return `git could not say whether it ignores it at the commit of the worktree: ${ignored.stderr.trim().replaceAll(/\s+/g, ' ')}`;
    }
    const target = path.join(worktree, file);
    let existing = path.dirname(target);
    while (!existsSync(existing)) {
      existing = path.dirname(existing);
    }
    if (!isInside(realpathSync(worktree), realpathSync(existing))) {
      return 'It would be written outside the worktree, behind a symbolic link.';
    }
    mkdirSync(path.dirname(target), { recursive: true });
    // Never over a file that is there already.
    copyFileSync(source, target, constants.COPYFILE_EXCL);
    return null;
  } catch (error) {
    return errorMessage(error);
  }
};

/** The files the environment names to copy, each once, however it is spelled. */
const filesToCopy = (): string[] => {
  const named = (process.env['PR_REBASER_COPY'] ?? '').split(/[\r\n]+/).map((file) => file.trim()).filter((file) => file !== '');
  return [...new Set(named.map((file) => pathWithin(file) ?? file))];
};

process.exitCode = await main(() => {
  const { positionals } = parseArgs({ options: {}, allowPositionals: true });
  if (0 < positionals.length) {
    throw new Error(USAGE);
  }
  const directory = dataDirectory();
  const task = readTask(directory);
  if (task === null) {
    throw new Error(`There is no task in ${directory}. This script is for a job that actions/resolve prepared.`);
  }
  const root = checkoutRoot();
  const worktree = path.join(root, WORKTREES_DIRECTORY, `rebase-${task.pullRequest}`);

  if (existsSync(worktree)) {
    const missingSubmodules = checkOutSubmodules(root, worktree);
    print({ worktree, alreadyThere: true, ...(0 < missingSubmodules.length ? { missingSubmodules } : {}) });
    return 0;
  }

  mkdirSync(path.dirname(worktree), { recursive: true });
  git(['worktree', 'add', '--detach', worktree, task.head], root);
  const missingSubmodules = checkOutSubmodules(root, worktree);
  const copiedFiles: string[] = [];
  const notCopied: { file: string; reason: string }[] = [];
  for (const file of filesToCopy()) {
    const reason = pathWithin(file) === null ? 'It is not a path inside the repository.' : copyIgnoredFile(root, worktree, file);
    if (reason === null) {
      copiedFiles.push(file);
    } else {
      notCopied.push({ file, reason });
    }
  }
  print({
    worktree,
    start: task.head,
    ...(0 < copiedFiles.length ? { copiedFiles } : {}),
    ...(0 < notCopied.length ? { notCopied } : {}),
    ...(0 < missingSubmodules.length ? { missingSubmodules } : {}),
  });
  return 0;
});
