/**
 * Applies updates to files with the code Renovate itself applies them with, so that a file
 * comes out as it would in a pull request of Renovate, and nobody has to edit it.
 *
 * Usage: npx --yes --package renovate@<version> node renovate-replace.ts <directory> <upgrades file> <result file> <version>
 *
 * It is run through npx, which puts the package of Renovate on the path (see replace.ts).
 * The upgrades are the ones Renovate logged, each with the version it goes to. For each,
 * Renovate looks for the place in the file, rewrites it, and reads the file again to
 * confirm that this dependency, and no other, is now where the update leads. An upgrade it
 * cannot place leaves the file as it was, and is named in the result file.
 *
 * The functions used here are not an interface Renovate promises to keep, like the messages
 * detect.ts reads. The version is pinned for both, and this script fails when the functions
 * are not where it expects them.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

type GlobalConfigModule = {
  GlobalConfig: { set: (config: Record<string, unknown>) => void };
};

type AutoReplaceModule = {
  doAutoReplace: (
    upgrade: Record<string, unknown>,
    existingContent: string,
    reuseExistingBranch: boolean,
    firstUpdate: boolean,
  ) => Promise<string | null>;
};

const USAGE = 'Usage: npx --yes --package renovate@<version> node renovate-replace.ts <directory> <upgrades file> <result file> <version>';

/** The directory of the package npx made available, which is next to the directory of its commands. */
const renovateRoot = (version: string): string => {
  for (const entry of (process.env['PATH'] ?? '').split(path.delimiter)) {
    const root = path.join(entry, '..', 'renovate');
    const manifest = path.join(root, 'package.json');
    if (path.basename(entry) !== '.bin' || !existsSync(manifest)) {
      continue;
    }
    const found = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: unknown };
    if (found.version === version) {
      return root;
    }
  }
  throw new Error(`Renovate ${version} is not on the path. Run this script through npx, with --package renovate@${version}.`);
};

const main = async (): Promise<number> => {
  const [directory, upgradesFile, resultFile, version] = process.argv.slice(2);
  if (directory === undefined || upgradesFile === undefined || resultFile === undefined || version === undefined) {
    process.stderr.write(`${USAGE}\n`);
    return 1;
  }

  // Renovate writes its log to the standard output, where nothing reads it.
  process.env['LOG_LEVEL'] = 'fatal';
  const root = renovateRoot(version);
  const load = async <T>(file: string): Promise<T> => {
    return await import(pathToFileURL(path.join(root, 'dist', file)).href) as T;
  };
  const { GlobalConfig } = await load<GlobalConfigModule>('config/global.js');
  const { doAutoReplace } = await load<AutoReplaceModule>('workers/repository/update/branch/auto-replace.js');
  // The directory Renovate reads and writes the files in. It refuses a path that leaves it.
  GlobalConfig.set({ localDir: directory });

  const upgrades = JSON.parse(readFileSync(upgradesFile, 'utf8')) as Record<string, unknown>[];
  const failed: string[] = [];
  // Renovate tells the first update of a branch from the ones after it, which may find their place already updated.
  let first = true;
  for (const upgrade of upgrades) {
    const packageFile = upgrade['packageFile'];
    const depName = typeof upgrade['depName'] === 'string' ? upgrade['depName'] : 'a dependency';
    if (typeof packageFile !== 'string' || path.relative(directory, path.resolve(directory, packageFile)).startsWith('..')) {
      failed.push(`${depName}: the file it is declared in is not one of the directory.`);
      continue;
    }
    const file = path.join(directory, packageFile);
    const content = readFileSync(file, 'utf8');
    try {
      const replaced = await doAutoReplace(upgrade, content, false, first);
      writeFileSync(file, replaced ?? content);
      if (replaced === null) {
        failed.push(`${depName} in ${packageFile}: Renovate did not apply the update.`);
      }
    } catch {
      // Renovate throws the same error whatever kept it from placing the update.
      writeFileSync(file, content);
      failed.push(`${depName} in ${packageFile}: Renovate found no place where the update applies.`);
    }
    first = false;
  }

  writeFileSync(resultFile, JSON.stringify({ failed }));
  return 0;
};

process.exitCode = await main();
