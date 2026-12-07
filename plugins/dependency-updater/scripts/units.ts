/**
 * Splits the dependencies of a group that are to be reviewed into units, each of which one
 * agent looks at. A dependency whose update can break the code that uses it gets a unit of
 * its own, so that whoever reviews it reads its release notes and nothing else. The rest
 * are put together by where they are declared, so that those of one part of the
 * repository are looked at next to each other.
 *
 * The units are the same for the same updates: nothing here is judged. What only a reader
 * can tell, such as a runtime and its types that state the same thing, is left to whoever
 * starts the agents, who may give several units to one.
 */
import path from 'node:path';

import { parseVersion } from './changes.ts';

import type { Update } from './shared.ts';

/** How many dependencies one unit of the rest holds at most. */
const BATCH_LIMIT = 20;
/** Below this many dependencies, a part of the repository is not worth a unit of its own. */
const SMALL = 5;

export type ReviewUnit = {
  /** What the unit holds, in a few words: a name for its file, and for whoever reads the plan. */
  label: string;
  /** Whether each dependency of the unit is looked at closely, as one that can break the code. */
  closely: boolean;
  names: string[];
};

/** Whether an update may change what the code that uses the dependency relies on. */
const canBreak = (update: Update): boolean => {
  if (update.updateType === 'major') {
    return true;
  }
  // Before version 1, a minor version is where things break.
  return update.updateType === 'minor' && parseVersion(update.currentValue ?? '')?.[0] === 0;
};

/**
 * The part of the repository a dependency is declared in: the directory its files share,
 * no deeper than two levels, such as `apps/web`. Empty for the root.
 */
const areaOf = (updates: Update[]): string => {
  const directories = updates.map((update) => path.posix.dirname(update.packageFile).split('/').filter((part) => part !== '.'));
  let [shared = []] = directories;
  for (const directory of directories) {
    const differs = shared.findIndex((part, index) => directory[index] !== part);
    shared = differs === -1 ? shared : shared.slice(0, differs);
  }
  return shared.slice(0, 2).join('/');
};

type Part = { manager: string; areas: string[]; names: string[] };

const labelOf = (part: Part): string => {
  const areas = part.areas.filter((area) => area !== '');
  return areas.length === 0 || 2 < areas.length ? part.manager : `${part.manager} in ${areas.join(' and ')}`;
};

/** Splits what is too large for one unit into units of about the same size. */
const split = (part: Part): Part[] => {
  const count = Math.ceil(part.names.length / BATCH_LIMIT);
  const size = Math.ceil(part.names.length / count);
  return Array.from({ length: count }, (_, index) => ({ ...part, names: part.names.slice(index * size, (index + 1) * size) }));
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
  const rest: string[] = [];
  for (const name of names) {
    const own = updatesOf(name);
    if (!own.some((update) => canBreak(update))) {
      rest.push(name);
      continue;
    }
    const source = own.find((update) => update.sourceUrl !== null)?.sourceUrl ?? null;
    const unit = source === null ? undefined : bySource.get(source);
    if (unit === undefined) {
      const created = { label: name, closely: true, names: [name] };
      units.push(created);
      if (source !== null) {
        bySource.set(source, created);
      }
    } else {
      unit.names.push(name);
    }
  }

  // The rest, by the package manager and the part of the repository.
  const parts = new Map<string, Part>();
  for (const name of rest) {
    const own = updatesOf(name);
    const manager = own[0]?.manager ?? '';
    const area = areaOf(own);
    const part = parts.get(`${manager}\n${area}`) ?? { manager, areas: [area], names: [] };
    part.names.push(name);
    parts.set(`${manager}\n${area}`, part);
  }

  // A part with few dependencies joins the next one of its package manager, and what is
  // still small after that is looked at together.
  const sorted = [...parts.values()].toSorted((left, right) => `${left.manager}\n${left.areas[0] ?? ''}`.localeCompare(`${right.manager}\n${right.areas[0] ?? ''}`));
  const joined: Part[] = [];
  for (const part of sorted) {
    const last = joined.at(-1);
    const fits = last !== undefined && last.manager === part.manager && last.names.length + part.names.length <= BATCH_LIMIT;
    if (last !== undefined && fits && (last.names.length < SMALL || part.names.length < SMALL)) {
      last.areas.push(...part.areas);
      last.names.push(...part.names);
    } else {
      joined.push({ ...part, areas: [...part.areas], names: [...part.names] });
    }
  }
  const small = joined.filter((part) => part.names.length < SMALL);
  const large = joined.filter((part) => SMALL <= part.names.length);
  const others: Part[] = 1 < small.length
    ? [{ manager: [...new Set(small.map((part) => part.manager))].join(', '), areas: [], names: small.flatMap((part) => part.names) }]
    : small;

  for (const part of [...large, ...others].flatMap((entry) => split(entry))) {
    units.push({ label: labelOf(part), closely: false, names: part.names });
  }
  return units;
};
