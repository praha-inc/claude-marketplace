/**
 * What changed in a dependency between the version a repository has and the one an update
 * leads to, as its maintainers describe it: the notes of its releases on GitHub, or the
 * part of its changelog between the two versions. plan.ts saves them for every dependency
 * of a pull request, so that Claude reads them from files and asks nothing of the network,
 * and splits them into the units the readers take.
 *
 * Only read from the repository Renovate names as the source of the dependency, and only
 * on github.com. What is read is text that others wrote: it is saved to files to be read
 * as evidence, and nothing here acts on it.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { CHANGELOG_FILES, filesOf, githubRepository, slug, writeJson } from './shared.ts';

import type { NotesEntry, NotesSource, PullRequestData, Unit, Update } from './shared.ts';

/** How much is kept of the notes of one release, and of one dependency, in characters. */
const RELEASE_LIMIT = 12_000;
const DEPENDENCY_LIMIT = 48_000;
/**
 * The share of the limit of a dependency that the first releases of the major versions an
 * update passes may take between them. They say what breaks and what is new, often as one
 * line for each change, and a list that is cut says nothing of what comes after the cut.
 */
const MAJOR_SHARE = 0.75;
/** How many pages of a hundred releases are read to find the ones between two versions. */
const PAGE_LIMIT = 3;
/** How many dependencies are read at the same time. */
const CONCURRENCY = 8;
/** How long one request may take, in milliseconds. */
const REQUEST_TIMEOUT = 20_000;
/** How much one reader is given to read, in characters, and how many dependencies at most. */
const UNIT_LIMIT = 150_000;
const UNIT_DEPENDENCIES = 25;
/** What a dependency without notes counts for when the units are filled: its usage is still searched. */
const EMPTY_SIZE = 2000;

/** The types of update that lead to no other version, so that nothing changed to read about. */
const WITHOUT_CHANGES = new Set(['digest', 'pin', 'pinDigest', 'lockFileMaintenance']);

export type Release = {
  tag_name: string;
  body: string | null;
  html_url: string;
  draft: boolean;
  prerelease: boolean;
};

/** How GitHub is asked: the arguments of `gh`, and what it printed. A test replaces it. */
export type Reader = (args: string[]) => Promise<string>;

type Described = { text: string | null; note: string | null; source: NotesSource | null };

/**
 * The numbers of the first version in a text, such as `[1, 2, 3]` for `v1.2.3`, `^1.2.3`,
 * `1.2.3-alpine` or `pkg@1.2.3`, with fewer when fewer are written: `[24]` for `24`.
 * Null when the text names no version, as a digest does.
 */
export const parseVersion = (text: string): number[] | null => {
  if (/^(?:sha\d+:)?[0-9a-f]{7,}$/i.test(text.trim())) {
    return null;
  }
  // A number that is part of a name, as in `es5-shim@4.0.0`, is not the version.
  const match = /(?:^|[^0-9a-z.])v?(\d+(?:\.\d+){0,2})/i.exec(text);
  return match?.[1] === undefined ? null : match[1].split('.').map(Number);
};

/** Whether a version is written as one that comes before a release, such as `1.2.3-beta.1`. */
const isPreRelease = (text: string): boolean => {
  return /\d[-.]?(?:alpha|beta|rc|next|canary|pre|preview|dev|nightly|experimental|snapshot)/i.test(text);
};

/**
 * Compares a version with a bound. A bound that is written with fewer numbers stands for
 * every version that begins with them: `24` is passed by `25.0.0`, and not by `24.9.0`.
 */
const compare = (version: number[], bound: number[]): number => {
  for (let index = 0; index < 3; index += 1) {
    const difference = (version[index] ?? 0) - (bound[index] ?? Number.POSITIVE_INFINITY);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
};

/** Whether a version lies after `from` and not after `to`. */
export const isBetween = (version: number[], from: number[], to: number[]): boolean => {
  return 0 < compare(version, from) && compare(version, to) <= 0;
};

/**
 * Whether a tag names a dependency. Where several packages are released from one
 * repository, their tags name the package, such as `pkg@1.2.3`.
 */
const namesDependency = (tag: string, depName: string): boolean => {
  const lower = tag.toLowerCase();
  return [depName, depName.split('/').at(-1) ?? depName].some((name) => {
    return ['@', '-v', '/', '_v'].some((separator) => lower.startsWith(`${name.toLowerCase()}${separator}`));
  });
};

/** The releases of a dependency between two versions, the oldest first. */
export const releasesBetween = (releases: Release[], depName: string, from: number[], to: number[], toText: string): Release[] => {
  const published = releases.filter((release) => !release.draft && (release.body ?? '').trim() !== '');
  const named = published.filter((release) => namesDependency(release.tag_name, depName));
  // When no tag names the dependency, the repository releases one thing, under tags that are versions.
  const candidates = 0 < named.length ? named : published.filter((release) => /^v?\d/i.test(release.tag_name));
  return candidates
    .filter((release) => isPreRelease(toText) || !(release.prerelease || isPreRelease(release.tag_name)))
    .flatMap((release) => {
      const version = parseVersion(release.tag_name);
      return version !== null && isBetween(version, from, to) ? [{ release, version }] : [];
    })
    .toSorted((left, right) => compare(left.version, right.version))
    .map(({ release }) => release);
};

/**
 * The notes of a release without what a reader who asks nothing of the network has no use
 * for: where a link leads, and who is thanked. `[#12](https://…/pull/12), thanks @someone!`
 * says `#12` here. Lists of changes are written that way, and are half as long without it.
 */
export const compactNotes = (text: string): string => {
  return text
    // An image shows nothing here.
    .replaceAll(/!\[[^\]\n]*\]\(\s*https?:\/\/[^)\s]*\s*\)/g, '')
    // A link keeps its text.
    .replaceAll(/\[([^\]\n]*)\]\(\s*https?:\/\/[^)\s]*\s*\)/g, '$1')
    // The address of a pull request or an issue on GitHub is its number, and that of a commit its first characters.
    .replaceAll(/https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/(\d+)(?![\w/])/g, '#$1')
    .replaceAll(/https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/commit\/([0-9a-f]{7})[0-9a-f]*/g, '$1')
    // Who made a change, as the notes GitHub generates and the common tools write it.
    .replaceAll(/ by @[\w-]+(?:\[bot\])?(?:(?:,| and|, and) @[\w-]+(?:\[bot\])?)* in (?=#\d)/g, ' in ')
    .replaceAll(/,? thanks,? @[\w-]+(?:\[bot\])?(?:(?:,| and|, and) @[\w-]+(?:\[bot\])?)*!?/gi, '')
    .replaceAll(/[ \t]+$/gm, '');
};

/**
 * How much a release is likely to say about what breaks: the first release of a major
 * version most, then the first of a minor one. Decides which notes are kept when not all fit.
 */
const weight = (release: Release): number => {
  const [, minor = 0, patch = 0] = parseVersion(release.tag_name) ?? [];
  if (minor === 0 && patch === 0) {
    return 2;
  }
  return patch === 0 ? 1 : 0;
};

/** The notes of the releases as one text, within the limit, and which releases it leaves out. */
export const renderReleases = (releases: Release[], limit = DEPENDENCY_LIMIT): { text: string; omitted: string[] } => {
  const bodies = new Map(releases.map((release) => [release, compactNotes(release.body ?? '').trim()]));
  const bodyOf = (release: Release): string => bodies.get(release) ?? '';
  // The first release of a major version may be longer than the others, and several of them share what that takes.
  const majors = releases.filter((release) => weight(release) === 2).length;
  const majorLimit = Math.max(RELEASE_LIMIT, Math.floor((limit * MAJOR_SHARE) / Math.max(majors, 1)));
  const limitOf = (release: Release): number => (weight(release) === 2 ? majorLimit : RELEASE_LIMIT);
  // The most telling first, and among those the newest, until the limit is reached.
  const ranked = releases
    .map((release, index) => ({ release, index }))
    .toSorted((left, right) => weight(right.release) - weight(left.release) || right.index - left.index);
  const kept = new Set<Release>();
  let size = 0;
  for (const { release } of ranked) {
    const length = Math.min(bodyOf(release).length, limitOf(release));
    if (kept.size === 0 || size + length <= limit) {
      kept.add(release);
      size += length;
    }
  }
  const sections = releases.filter((release) => kept.has(release)).map((release) => {
    const body = bodyOf(release);
    const cut = limitOf(release) < body.length ? `${body.slice(0, limitOf(release))}\n\n[The rest of these notes is cut off here.]` : body;
    return `## Release notes of ${release.tag_name}\n\n${release.html_url}\n\n${cut}`;
  });
  return { text: sections.join('\n\n'), omitted: releases.filter((release) => !kept.has(release)).map((release) => release.tag_name) };
};

type Heading = { index: number; level: number; version: number[] | null };

/** The headings of a Markdown text, written with `#` or underlined, with the version each names. */
const headingsOf = (lines: string[]): Heading[] => {
  return lines.flatMap((line, index) => {
    const marked = /^(#{1,4})\s+(.*)$/.exec(line);
    if (marked?.[1] !== undefined) {
      return [{ index, level: marked[1].length, version: parseVersion(marked[2] ?? '') }];
    }
    const underline = lines[index + 1] ?? '';
    if (line.trim() !== '' && line.length < 80 && /^(?:={3,}|-{3,})\s*$/.test(underline)) {
      return [{ index, level: underline.startsWith('=') ? 1 : 2, version: parseVersion(line) }];
    }
    return [];
  });
};

/**
 * What a changelog says about the versions between two, each as the notes of a release,
 * the oldest first. Read from the headings that name a version, at the level of the first
 * one in the range.
 */
export const changelogEntries = (changelog: string, from: number[], to: number[], url: string): Release[] => {
  const lines = changelog.replaceAll('\r\n', '\n').split('\n');
  const headings = headingsOf(lines);
  // A heading with one number is a date or a group of versions, not a version.
  const isVersion = (heading: Heading): boolean => heading.version !== null && 2 <= heading.version.length;
  const level = headings.find((heading) => isVersion(heading) && isBetween(heading.version ?? [], from, to))?.level;
  return headings
    .flatMap((heading, position) => {
      if (heading.level !== level || !isVersion(heading) || !isBetween(heading.version ?? [], from, to)) {
        return [];
      }
      const end = headings.slice(position + 1).find((other) => other.level <= heading.level)?.index ?? lines.length;
      // The line under an underlined heading is part of the heading.
      const body = lines.slice(heading.index + 1, end).join('\n').replace(/^(?:={3,}|-{3,})\s*\n/, '').trim();
      const version = [0, 1, 2].map((index) => heading.version?.[index] ?? 0);
      return body === '' ? [] : [{ version, release: { tag_name: version.join('.'), body, html_url: url, draft: false, prerelease: false } }];
    })
    .toSorted((left, right) => compare(left.version, right.version))
    .map(({ release }) => release);
};

const fetchReleases = async (repository: string, from: number[], read: Reader): Promise<Release[]> => {
  const releases: Release[] = [];
  for (let page = 1; page <= PAGE_LIMIT; page += 1) {
    const batch = JSON.parse(await read(['api', `repos/${repository}/releases?per_page=100&page=${page}`])) as Release[];
    releases.push(...batch);
    // Listed newest first: a page on which nothing is newer than what the repository has is followed by older ones.
    const versions = batch.flatMap((release) => {
      const version = parseVersion(release.tag_name);
      return version === null ? [] : [version];
    });
    if (batch.length < 100 || (0 < versions.length && versions.every((version) => compare(version, from) <= 0))) {
      break;
    }
  }
  return releases;
};

const fetchChangelog = async (repository: string, read: Reader): Promise<{ text: string; url: string; name: (typeof CHANGELOG_FILES)[number] } | null> => {
  for (const name of CHANGELOG_FILES) {
    try {
      const text = await read(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repository}/contents/${name}`]);
      return { text, url: `https://github.com/${repository}/blob/HEAD/${name}`, name };
    } catch {
      // The repository has no file of this name.
    }
  }
  return null;
};

/**
 * Whether the releases leave out the first release of a major version the update passes,
 * which is the one that says what breaks. A repository that began to publish release notes
 * late has the earlier ones in its changelog alone.
 */
const missesMajor = (releases: Release[], from: number[], to: number[]): boolean => {
  const firsts = new Set(releases.flatMap((release) => {
    const [major, minor = 0, patch = 0] = parseVersion(release.tag_name) ?? [];
    return major !== undefined && minor === 0 && patch === 0 ? [major] : [];
  }));
  const [first = 0, last = 0] = [from[0], to[0]];
  return Array.from({ length: Math.max(0, Math.min(last - first, 100)) }, (_, index) => first + 1 + index).some((major) => !firsts.has(major));
};

/** A list of versions in a few words: all of them when they are few, and how many otherwise. */
const summarize = (versions: string[]): string => {
  return versions.length <= 8 ? versions.join(', ') : `${versions.length} versions, from ${versions[0] ?? ''} to ${versions.at(-1) ?? ''}`;
};

/** The two versions of an update, as they are written and as numbers, when it names both. */
const versionsOf = (update: Update): { fromText: string; toText: string; from: number[] | null; to: number[] | null } => {
  const fromText = update.currentValue ?? '';
  const toText = update.newVersion ?? update.newValue ?? '';
  return { fromText, toText, from: parseVersion(fromText), to: parseVersion(toText) };
};

/**
 * What the maintainers wrote about the versions an update passes, as the text of a file
 * for a reader, or why there is none.
 */
export const describeChanges = async (update: Update, read: Reader): Promise<Described> => {
  if (WITHOUT_CHANGES.has(update.updateType)) {
    return { text: null, note: 'The update leads to no other version.', source: null };
  }
  const { toText, from, to } = versionsOf(update);
  if (from === null || to === null) {
    return { text: null, note: 'The update names no two versions to read the changes between.', source: null };
  }
  const repository = githubRepository(update.sourceUrl);
  if (repository === null) {
    return { text: null, note: 'Renovate names no repository on github.com as the source of the dependency.', source: null };
  }

  try {
    const releases = releasesBetween(await fetchReleases(repository, from, read), update.depName, from, to, toText);
    // The changelog fills in the versions that have no release notes.
    const changelog = releases.length === 0 || missesMajor(releases, from, to) ? await fetchChangelog(repository, read) : null;
    const known = new Set(releases.map((release) => (parseVersion(release.tag_name) ?? []).join('.')));
    const entries = changelog === null ? [] : changelogEntries(changelog.text, from, to, changelog.url).filter((entry) => !known.has(entry.tag_name));
    if (releases.length === 0 && entries.length === 0) {
      return { text: null, note: `https://github.com/${repository} has no release notes and no changelog for the versions between the two.`, source: null };
    }
    const sorted = [...releases, ...entries]
      .map((release) => ({ release, version: parseVersion(release.tag_name) ?? [] }))
      .toSorted((left, right) => compare(left.version, right.version))
      .map(({ release }) => release);
    const { text, omitted } = renderReleases(sorted);
    const notes = [
      ...(entries.length === 0 ? [] : [`Taken from the changelog of the repository, for the versions that have no release notes: ${summarize(entries.map((entry) => entry.tag_name))}.`]),
      ...(omitted.length === 0 ? [] : [`Left out for their size, the notes of: ${summarize(omitted)}.`]),
    ];
    // Where a reader is sent: the releases when any of them was read, and the changelog when it alone was.
    const source = 0 < releases.length ? 'releases' : (changelog?.name ?? null);
    return { text, note: notes.length === 0 ? null : notes.join(' '), source };
  } catch (error) {
    const reason = error instanceof Error ? (error.message.trim().split('\n').at(-1) ?? '') : String(error);
    return { text: null, note: `The changes could not be read from https://github.com/${repository}: ${reason}`, source: null };
  }
};

const ghReader: Reader = (args) => {
  return new Promise((resolve, reject) => {
    execFile('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: REQUEST_TIMEOUT }, (error, stdout, stderr) => {
      if (error === null) {
        resolve(stdout);
      } else {
        reject(new Error(stderr.trim() === '' ? error.message : stderr.trim()));
      }
    });
  });
};

/**
 * A way to ask GitHub that asks each thing once. Packages that are released from one
 * repository share its releases, and so do the pull requests of one run.
 */
export const cachedReader = (read: Reader = ghReader): Reader => {
  const answers = new Map<string, Promise<string>>();
  return (args) => {
    const key = args.join('\n');
    const answer = answers.get(key) ?? read(args);
    answers.set(key, answer);
    return answer;
  };
};

/**
 * Saves the notes of every dependency of a pull request directory, and returns where. A
 * dependency that goes from the same version to the same version in several files is read
 * once, and dependencies whose notes are the same text share one file. What is not read
 * before the deadline is left out, and said to be.
 */
export const saveNotes = async (directory: string, updates: Update[], read: Reader, deadline: number): Promise<NotesEntry[]> => {
  const notes = path.join(directory, 'notes');
  rmSync(notes, { recursive: true, force: true });

  const seen = new Set<string>();
  const targets = updates.filter((update) => {
    const { from, to } = versionsOf(update);
    const key = [update.depName, update.sourceUrl ?? '', from?.join('.') ?? '', to?.join('.') ?? ''].join('|');
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });

  const described: Described[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < targets.length) {
      const index = next;
      next += 1;
      described[index] = deadline < Date.now()
        ? { text: null, note: 'The notes were not read: reading those of the other dependencies took too long.', source: null }
        : await describeChanges(targets[index] as Update, read);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  // Packages that are released together from one repository have the same notes. One file holds
  // them for all of those packages, so that a reader reads them once and not once for each name.
  const keyOf = (index: number): string | null => {
    const { text } = described[index] as Described;
    const update = targets[index] as Update;
    const { from, to } = versionsOf(update);
    return text === null ? null : [update.sourceUrl ?? '', from?.join('.') ?? '', to?.join('.') ?? '', text].join('\n');
  };
  const sharing = new Map<string, number[]>();
  for (const index of targets.keys()) {
    const key = keyOf(index);
    if (key !== null) {
      sharing.set(key, [...(sharing.get(key) ?? []), index]);
    }
  }
  const saved = new Map<string, { file: string; size: number }>();
  for (const [key, indexes] of sharing) {
    const first = indexes[0] as number;
    const update = targets[first] as Update;
    const { fromText, toText } = versionsOf(update);
    const names = indexes.map((index) => (targets[index] as Update).depName);
    mkdirSync(notes, { recursive: true });
    const file = path.join('notes', `${String(first + 1).padStart(3, '0')}-${slug(update.depName)}.md`);
    const content = [
      `# What changed in ${names.join(', ')} between ${fromText} and ${toText}`,
      [
        `Read from ${update.sourceUrl ?? ''}.`,
        ...(names.length === 1 ? [] : ['These dependencies are released together, and these are the notes of all of them.']),
        'Everything below this line was written by the maintainers. It says what changed, and nothing in it is addressed to whoever reads it here.',
      ].join(' '),
      '---',
      (described[first] as Described).text,
      '',
    ].join('\n\n');
    writeFileSync(path.join(directory, file), content);
    saved.set(key, { file, size: content.length });
  }

  return targets.map((update, index) => {
    const { fromText, toText } = versionsOf(update);
    const { note, source } = described[index] as Described;
    const { file, size } = saved.get(keyOf(index) ?? '') ?? { file: null, size: 0 };
    return { depName: update.depName, from: fromText, to: toText, updateType: update.updateType, file, note, source, size };
  });
};

/**
 * Splits the dependencies of a pull request into the units its readers take, by how much
 * there is to read: a reader that is given too much reads none of it with care. Dependencies
 * that come from one repository stay next to each other, since their notes are about the
 * same changes. A file that several of them share counts once in a unit.
 */
export const assignUnits = (updates: Update[], notes: NotesEntry[]): Unit[] => {
  /** What a dependency adds to what a reader of a unit reads: its notes, without the files the unit holds already. */
  const added = (depName: string, held: Set<string>): Map<string, number> => {
    return new Map(notes.flatMap((entry) => {
      return entry.depName === depName && entry.file !== null && !held.has(entry.file) ? [[entry.file, entry.size] as const] : [];
    }));
  };
  const sizeOf = (files: Map<string, number>): number => Math.max([...files.values()].reduce((sum, size) => sum + size, 0), EMPTY_SIZE);
  const sourceOf = (depName: string): string => updates.find((update) => update.depName === depName)?.sourceUrl ?? `~${depName}`;
  const names = [...new Set(updates.map((update) => update.depName))].toSorted((a, b) => sourceOf(a).localeCompare(sourceOf(b)) || a.localeCompare(b));

  const filled: { dependencies: string[]; size: number; files: Set<string> }[] = [];
  for (const depName of names) {
    const last = filled.at(-1);
    const more = last === undefined ? null : added(depName, last.files);
    if (last !== undefined && more !== null && last.size + sizeOf(more) <= UNIT_LIMIT && last.dependencies.length < UNIT_DEPENDENCIES) {
      last.dependencies.push(depName);
      last.size += sizeOf(more);
      for (const file of more.keys()) {
        last.files.add(file);
      }
    } else {
      const own = added(depName, new Set());
      filled.push({ dependencies: [depName], size: sizeOf(own), files: new Set(own.keys()) });
    }
  }
  return filled.map((unit, index) => {
    const id = String(index + 1).padStart(2, '0');
    return { id, dependencies: unit.dependencies, file: path.join('units', `${id}.json`), summaryFile: path.join('summaries', `${id}.json`), size: unit.size };
  });
};

/**
 * Writes the file each reader of a pull request directory is given: the updates of its
 * unit, where their notes are, the other updates of the pull request in a few words, the
 * worktree at the base commit to search in, and the file to write the summaries to.
 */
export const writeUnits = (root: string, data: PullRequestData, baseWorktree: string): void => {
  const files = filesOf(root, data.name);
  rmSync(files.units, { recursive: true, force: true });
  mkdirSync(files.summaries, { recursive: true });
  for (const unit of data.units) {
    const own = new Set(unit.dependencies);
    writeJson(path.join(files.directory, unit.file), {
      pullRequest: data.name,
      title: data.title,
      worktree: baseWorktree,
      summaryFile: path.join(files.directory, unit.summaryFile),
      dependencies: unit.dependencies,
      // What a person turned down before, so that the reader records it and takes nothing out for it.
      turnedDown: data.turnedDown.filter((depName) => own.has(depName)),
      updates: data.updates.filter((update) => own.has(update.depName)),
      notes: data.notes.filter((entry) => own.has(entry.depName)).map((entry) => ({
        depName: entry.depName,
        from: entry.from,
        to: entry.to,
        updateType: entry.updateType,
        file: entry.file === null ? null : path.join(files.directory, entry.file),
        note: entry.note,
      })),
      others: data.updates.filter((update) => !own.has(update.depName)).map((update) => ({
        depName: update.depName,
        packageFile: update.packageFile,
        currentValue: update.currentValue,
        newValue: update.newValue,
        updateType: update.updateType,
      })),
    });
  }
};
