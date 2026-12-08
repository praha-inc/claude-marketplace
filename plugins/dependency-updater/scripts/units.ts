/**
 * Takes the units the review of a group is split into, checks them, and writes the file
 * each unit is given: its updates, what changed in them between the two versions, and the
 * other updates of the group in a few words. It also names, for each unit, the file that
 * the summaries of its updates are written to once the unit is reviewed.
 *
 * Usage: node units.ts <session directory> <action> --unit <dependency>[,<dependency>]... [--unit ...]...
 *
 * Which dependencies are looked at together is for a reader to say, who can tell a runtime
 * from its types and a test tool from a framework. What must not depend on a reader is
 * checked here: every dependency that is to be reviewed is in exactly one unit, so that
 * none goes into its group unseen.
 *
 * It can be run again until the review is recorded, which replaces the units.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { parseVersion, saveChanges } from './changes.ts';
import { actionFiles, errorMessage, findAction, namesToReview, readSession, slug } from './shared.ts';

import type { Changes } from './changes.ts';
import type { Update } from './shared.ts';

const USAGE = 'Usage: node units.ts <session directory> <action> --unit <dependency>[,<dependency>]... [--unit ...]...';

/** How many dependencies one unit holds at most: more than one reviewer reads with care. */
const UNIT_LIMIT = 25;

/** Whether an update may change what the code that uses the dependency relies on. */
const canBreak = (update: Update): boolean => {
  // Before version 1, a minor version is where things break.
  return update.updateType === 'major' || (update.updateType === 'minor' && parseVersion(update.currentValue ?? '')?.[0] === 0);
};

/** What is wrong with the units, as sentences for whoever chose them, or nothing. */
const problemsOf = (units: string[][], names: string[]): string[] => {
  const problems: string[] = [];
  const wanted = new Set(names);
  const seen = new Set<string>();
  for (const [index, unit] of units.entries()) {
    if (unit.length === 0) {
      problems.push(`The unit ${index + 1} names no dependency.`);
    }
    if (UNIT_LIMIT < unit.length) {
      problems.push(`The unit ${index + 1} holds ${unit.length} dependencies. Split it: a unit holds ${UNIT_LIMIT} at most.`);
    }
    for (const name of unit) {
      if (!wanted.has(name)) {
        problems.push(`"${name}" is not a dependency to review.`);
      } else if (seen.has(name)) {
        problems.push(`"${name}" is in more than one unit.`);
      }
      seen.add(name);
    }
  }
  const missing = names.filter((name) => !seen.has(name));
  if (0 < missing.length) {
    problems.push(`In no unit: ${missing.join(', ')}.`);
  }
  return problems;
};

const main = async (): Promise<number> => {
  try {
    const { values, positionals } = parseArgs({
      options: { unit: { type: 'string', multiple: true } },
      allowPositionals: true,
    });
    const [target, id] = positionals;
    if (target === undefined || id === undefined || 2 < positionals.length) {
      throw new Error(USAGE);
    }
    const directory = path.resolve(target);
    const action = findAction(readSession(directory), id);
    const names = namesToReview(action);
    if (action.type !== 'open' || names.length === 0) {
      throw new Error(`The action ${id} has no updates that wait for a review.`);
    }

    const units = (values.unit ?? []).map((value) => [...new Set(value.split(',').map((name) => name.trim()).filter((name) => name !== ''))]);
    const problems = problemsOf(units, names);
    if (0 < problems.length) {
      throw new Error([...problems, `The dependencies to review: ${names.join(', ')}.`].join('\n'));
    }

    const files = actionFiles(directory, id);
    let changes: Changes[] | string;
    try {
      changes = await saveChanges(files.changes, action.updates, names);
    } catch (error) {
      // A review without the changes still looks at the repository.
      changes = `What changed could not be read: ${errorMessage(error)}`;
    }

    rmSync(files.review, { recursive: true, force: true });
    mkdirSync(files.review, { recursive: true });
    // What an earlier split of the review wrote down is of other units.
    rmSync(files.summaries, { recursive: true, force: true });
    mkdirSync(files.summaries, { recursive: true });
    const warnings: string[] = [];
    const reviews = units.map((unit, index) => {
      const own = new Set(unit);
      const updates = action.updates.filter((update) => own.has(update.depName));
      const breaking = unit.filter((name) => updates.some((update) => update.depName === name && canBreak(update)));
      const [first = ''] = unit;
      const name = `${String(index + 1).padStart(2, '0')}-${slug(first)}.json`;
      const file = path.join(files.review, name);
      // Looked at closely as a whole: a reviewer is not told which of its dependencies to read less of.
      const closely = 0 < breaking.length;
      if (closely && breaking.length < unit.length && 5 < unit.length) {
        warnings.push(`The unit ${index + 1} holds ${breaking.join(', ')}, whose update can break the code that uses it, with ${unit.length - breaking.length} others. All of them are looked at closely now: such a dependency is better in a unit of its own, with only what belongs to it.`);
      }
      writeFileSync(file, `${JSON.stringify({
        toReview: unit,
        closely,
        updates,
        others: action.updates.filter((update) => !own.has(update.depName)).map((update) => ({
          depName: update.depName,
          packageFile: update.packageFile,
          currentValue: update.currentValue,
          newValue: update.newValue,
          updateType: update.updateType,
        })),
        changes: typeof changes === 'string' ? changes : changes.filter((entry) => own.has(entry.depName)),
      }, null, 2)}\n`);
      // Where whoever reads the report of the unit writes down what it says each update changes, for review.ts to record.
      return { file, summaryFile: path.join(files.summaries, name), dependencies: unit, closely };
    });

    process.stdout.write(`${JSON.stringify({ action: id, reviews, ...(warnings.length === 0 ? {} : { warnings }) }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

process.exitCode = await main();
