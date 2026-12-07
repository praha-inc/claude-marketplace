/**
 * Splits the dependencies of a group that are to be reviewed into units, each of which one
 * agent looks at. A dependency whose update can break the code that uses it gets a unit of
 * its own, so that whoever reviews it reads its release notes and nothing else. The rest
 * are put together in the order of where they are declared, so that those of one part of
 * the repository are looked at next to each other.
 *
 * The units are the same for the same updates: nothing here is judged. What only a reader
 * can tell, such as a runtime and its types that state the same thing, is left to whoever
 * starts the agents, who may give several units to one.
 */
import { parseVersion } from './changes.ts';

import type { Update } from './shared.ts';

/** How many dependencies one unit of the rest holds at most. */
const BATCH_LIMIT = 20;

export type ReviewUnit = {
  /** What the unit holds, in a few words: a name for its file. */
  label: string;
  /** Whether each dependency of the unit is looked at closely, as one that can break the code. */
  closely: boolean;
  names: string[];
};

/** Whether an update may change what the code that uses the dependency relies on. */
const canBreak = (update: Update): boolean => {
  // Before version 1, a minor version is where things break.
  return update.updateType === 'major' || (update.updateType === 'minor' && parseVersion(update.currentValue ?? '')?.[0] === 0);
};

/**
 * The units of a review, for the dependencies named. First one for each dependency that
 * can break, with the others that are released from the same repository, then the rest.
 */
export const reviewUnits = (updates: Update[], names: string[]): ReviewUnit[] => {
  const updatesOf = (name: string): Update[] => updates.filter((update) => update.depName === name);

  const units: ReviewUnit[] = [];
  // Packages of one repository share their release notes, and are usually moved together.
  const bySource = new Map<string, ReviewUnit>();
  const rest: { name: string; manager: string; place: string }[] = [];
  for (const name of names) {
    const own = updatesOf(name);
    if (!own.some((update) => canBreak(update))) {
      rest.push({ name, manager: own[0]?.manager ?? '', place: `${own[0]?.manager ?? ''}\n${own[0]?.packageFile ?? ''}` });
      continue;
    }
    const source = own.find((update) => update.sourceUrl !== null)?.sourceUrl ?? name;
    const unit = bySource.get(source) ?? { label: name, closely: true, names: [] };
    if (unit.names.length === 0) {
      units.push(unit);
      bySource.set(source, unit);
    }
    unit.names.push(name);
  }

  // The rest by package manager and file, in units of about the same size.
  const sorted = rest.toSorted((left, right) => left.place.localeCompare(right.place));
  const count = Math.ceil(sorted.length / BATCH_LIMIT);
  const size = Math.ceil(sorted.length / Math.max(count, 1));
  for (let index = 0; index < count; index += 1) {
    const batch = sorted.slice(index * size, (index + 1) * size);
    units.push({
      label: [...new Set(batch.map((entry) => entry.manager))].join(', '),
      closely: false,
      names: batch.map((entry) => entry.name),
    });
  }
  return units;
};
