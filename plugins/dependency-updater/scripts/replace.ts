/**
 * Works out what the updates of an action change in the files under `.github/`, as a patch.
 *
 * Those files are not left to whoever prepares the action. A workflow decides what runs
 * with the secrets of the repository, and where Claude prepares a session in CI it is not
 * allowed to change one. So the change is made by the code Renovate itself applies an update
 * with (renovate-replace.ts), from what Renovate reported and nothing else, when the session
 * begins. work.ts puts the patch into the worktree of the action, and publish.ts checks the
 * commit like any other.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { renovateEnvironment } from './detect.ts';
import { git, gitRaw, isAppliedByScript, run, updateKey } from './shared.ts';

import type { Replacement } from './detect.ts';
import type { Update } from './shared.ts';

const SCRIPT = path.join(import.meta.dirname, 'renovate-replace.ts');

/** What the script is not given: it reads and writes files, and looks nothing up. */
const TOKENS = new Set(['GITHUB_COM_TOKEN', 'RENOVATE_GITHUB_COM_TOKEN', 'RENOVATE_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']);

export type ReplacementPatch = {
  /** The patch, or null when the updates change nothing under `.github/`. */
  patch: string | null;
  /** The updates that were not applied, and why. */
  failed: string[];
};

/** Identifies the place a dependency is declared at, whatever it is updated to. */
const declarationKey = (update: Update): string => {
  return [update.manager, update.packageFile, update.depName, update.currentValue ?? '', update.currentDigest ?? ''].join('|');
};

/**
 * What Renovate needs to apply an update: one upgrade for each place the file declares the
 * dependency at.
 */
const upgradesFor = (replacements: Replacement[], update: Update): Record<string, unknown>[] => {
  const declared = replacements.filter((replacement) => declarationKey(replacement.update) === declarationKey(update));
  const exact = declared.filter((replacement) => updateKey(replacement.update) === updateKey(update));
  if (0 < exact.length) {
    return exact.map((replacement) => replacement.upgrade);
  }
  // The update is not one Renovate reports now: an isolated pull request stays at the
  // version it was opened for while newer ones come out. The places are the same, and the
  // version is the one of the update.
  const places = new Map<unknown, Record<string, unknown>>();
  for (const { upgrade } of declared) {
    if (!places.has(upgrade['depIndex'])) {
      places.set(upgrade['depIndex'], upgrade);
    }
  }
  return [...places.values()].map((upgrade) => ({
    ...upgrade,
    newValue: update.newValue,
    newVersion: update.newVersion,
    newDigest: update.newDigest,
    updateType: update.updateType,
    isPinDigest: update.updateType === 'pinDigest',
  }));
};

/**
 * Applies the updates to the files under `.github/` of a worktree that is at the base
 * branch, returns the difference, and leaves the worktree as it was. The version of
 * Renovate is the one that reported the replacements.
 */
export const replacementPatch = (worktree: string, version: string, replacements: Replacement[], updates: Update[]): ReplacementPatch => {
  const failed: string[] = [];
  const upgrades: Record<string, unknown>[] = [];
  for (const update of updates.filter((candidate) => isAppliedByScript(candidate))) {
    const found = upgradesFor(replacements, update);
    if (found.length === 0) {
      failed.push(`${update.depName} in ${update.packageFile}: Renovate does not report an update of it from ${update.currentValue ?? update.currentDigest ?? 'its version'} on the base branch.`);
    }
    upgrades.push(...found);
  }
  if (upgrades.length === 0) {
    return { patch: null, failed };
  }

  const temporary = mkdtempSync(path.join(tmpdir(), 'dependency-updater-replace-'));
  try {
    const upgradesFile = path.join(temporary, 'upgrades.json');
    const resultFile = path.join(temporary, 'result.json');
    writeFileSync(upgradesFile, JSON.stringify(upgrades));

    const result = run(
      'npx',
      ['--yes', '--package', `renovate@${version}`, 'node', SCRIPT, worktree, upgradesFile, resultFile, version],
      { cwd: worktree, env: Object.fromEntries(Object.entries(renovateEnvironment(version)).filter(([name]) => !TOKENS.has(name))) },
    );
    if (result.status !== 0) {
      throw new Error(`The updates of the files under .github/ could not be applied with Renovate ${version}:\n${result.stderr.trim()}`);
    }
    const outcome = JSON.parse(readFileSync(resultFile, 'utf8')) as { failed: string[] };
    failed.push(...outcome.failed);

    const patch = gitRaw(['diff', '--binary'], worktree);
    return { patch: patch.trim() === '' ? null : patch, failed };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
    git(['checkout', '--', '.'], worktree);
  }
};
