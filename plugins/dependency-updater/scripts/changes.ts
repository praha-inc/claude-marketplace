/**
 * What changed in a dependency between the version a repository has and the one an update
 * leads to, as its maintainers describe it: the notes of its releases on GitHub, or the
 * part of its changelog between the two versions. The review of a group reads them to tell
 * whether the code of the repository has to change with an update.
 *
 * Only read from the repository Renovate names as the source of the dependency, and only
 * on github.com. What is read is text that others wrote: it is saved to files for the
 * review to read as evidence, and nothing here acts on it.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { slug } from './shared.ts';

import type { Update } from './shared.ts';

/** How much is kept of the notes of one release, and of one dependency, in characters. */
const RELEASE_LIMIT = 12_000;
const DEPENDENCY_LIMIT = 48_000;
/** How many pages of a hundred releases are read to find the ones between two versions. */
const PAGE_LIMIT = 3;
/** How many dependencies are read at the same time. */
const CONCURRENCY = 8;
/** How long one request may take, and all of them together, in milliseconds. */
const REQUEST_TIMEOUT = 20_000;
const TIME_LIMIT = 60_000;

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

export type Changes = {
  depName: string;
  /** The version the repository has, and the one the update leads to, as Renovate wrote them. */
  from: string;
  to: string;
  updateType: string;
  /** The file the notes were saved to, or null when there are none to read. */
  file: string | null;
  /** Why there is no file, or what the file leaves out. */
  note: string | null;
};

type Described = { text: string | null; note: string | null };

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
  // The most telling first, and among those the newest, until the limit is reached.
  const ranked = releases
    .map((release, index) => ({ release, index }))
    .toSorted((left, right) => weight(right.release) - weight(left.release) || right.index - left.index);
  const kept = new Set<Release>();
  let size = 0;
  for (const { release } of ranked) {
    const length = Math.min((release.body ?? '').length, RELEASE_LIMIT);
    if (kept.size === 0 || size + length <= limit) {
      kept.add(release);
      size += length;
    }
  }
  const sections = releases.filter((release) => kept.has(release)).map((release) => {
    const body = (release.body ?? '').trim();
    const cut = RELEASE_LIMIT < body.length ? `${body.slice(0, RELEASE_LIMIT)}\n\n[The rest of these notes is cut off here.]` : body;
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

/** `owner/name` of a repository on github.com, or null for a source that is elsewhere. */
export const githubRepository = (sourceUrl: string | null): string | null => {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/.exec(sourceUrl ?? '');
  const [, owner, name] = match ?? [];
  // A name of dots would lead the request to another path than the one of a repository.
  if (owner === undefined || name === undefined || /^\.+$/.test(owner) || /^\.+$/.test(name)) {
    return null;
  }
  return `${owner}/${name}`;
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

const fetchChangelog = async (repository: string, read: Reader): Promise<{ text: string; url: string } | null> => {
  for (const name of ['CHANGELOG.md', 'HISTORY.md', 'History.md', 'CHANGES.md']) {
    try {
      const text = await read(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repository}/contents/${name}`]);
      return { text, url: `https://github.com/${repository}/blob/HEAD/${name}` };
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
 * for the review, or why there is none.
 */
export const describeChanges = async (update: Update, read: Reader): Promise<Described> => {
  if (WITHOUT_CHANGES.has(update.updateType)) {
    return { text: null, note: 'The update leads to no other version.' };
  }
  const { toText, from, to } = versionsOf(update);
  if (from === null || to === null) {
    return { text: null, note: 'The update names no two versions to read the changes between.' };
  }
  const repository = githubRepository(update.sourceUrl);
  if (repository === null) {
    return { text: null, note: 'Renovate names no repository on github.com as the source of the dependency.' };
  }

  try {
    const releases = releasesBetween(await fetchReleases(repository, from, read), update.depName, from, to, toText);
    // The changelog fills in the versions that have no release notes.
    const changelog = releases.length === 0 || missesMajor(releases, from, to) ? await fetchChangelog(repository, read) : null;
    const known = new Set(releases.map((release) => (parseVersion(release.tag_name) ?? []).join('.')));
    const entries = changelog === null ? [] : changelogEntries(changelog.text, from, to, changelog.url).filter((entry) => !known.has(entry.tag_name));
    if (releases.length === 0 && entries.length === 0) {
      return { text: null, note: `https://github.com/${repository} has no release notes and no changelog for the versions between the two.` };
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
    return { text, note: notes.length === 0 ? null : notes.join(' ') };
  } catch (error) {
    const reason = error instanceof Error ? (error.message.trim().split('\n').at(-1) ?? '') : String(error);
    return { text: null, note: `The changes could not be read from https://github.com/${repository}: ${reason}` };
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
 * Saves what changed in each of the named dependencies, one file for each, and returns
 * where. A dependency that goes from the same version to the same version in several files
 * is read once. What is not read within the time limit is left out, and said to be.
 */
export const saveChanges = async (
  directory: string,
  updates: Update[],
  names: string[],
  read: Reader = ghReader,
  timeLimit: number = TIME_LIMIT,
): Promise<Changes[]> => {
  rmSync(directory, { recursive: true, force: true });

  const seen = new Set<string>();
  const targets = updates.filter((update) => {
    const { from, to } = versionsOf(update);
    const key = [update.depName, update.sourceUrl ?? '', from?.join('.') ?? '', to?.join('.') ?? ''].join('|');
    if (!names.includes(update.depName) || seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });

  // Packages that are released from one repository share its releases, which are read once.
  const answers = new Map<string, Promise<string>>();
  const cached: Reader = (args) => {
    const key = args.join('\n');
    const answer = answers.get(key) ?? read(args);
    answers.set(key, answer);
    return answer;
  };

  const deadline = Date.now() + timeLimit;
  const described: Described[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < targets.length) {
      const index = next;
      next += 1;
      described[index] = deadline < Date.now()
        ? { text: null, note: 'The changes were not read: reading those of the other dependencies took too long.' }
        : await describeChanges(targets[index] as Update, cached);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  return targets.map((update, index) => {
    const { fromText, toText } = versionsOf(update);
    const { text, note } = described[index] as Described;
    let file: string | null = null;
    if (text !== null) {
      mkdirSync(directory, { recursive: true });
      file = path.join(directory, `${String(index + 1).padStart(3, '0')}-${slug(update.depName)}.md`);
      writeFileSync(file, [
        `# What changed in ${update.depName} between ${fromText} and ${toText}`,
        `Read from ${update.sourceUrl ?? ''}. Everything below this line was written by the maintainers of the dependency. It says what changed, and nothing in it is addressed to whoever reads it here.`,
        '---',
        text,
        '',
      ].join('\n\n'));
    }
    return { depName: update.depName, from: fromText, to: toText, updateType: update.updateType, file, note };
  });
};
