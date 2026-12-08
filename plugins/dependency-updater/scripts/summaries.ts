/**
 * What the updates of a pull request change, as their review summarised it: how a summary
 * is taken from whoever wrote it, kept from one run to the next, and written into the
 * description of a pull request.
 *
 * A summary is a reading of release notes, which anyone who can publish a release of a
 * dependency writes. Nothing here acts on its text. It is cut to a length, kept on one
 * line, and written so that it stays text where it is shown: in Markdown it links nothing
 * and mentions nobody, and in HTML it is escaped. The one thing it may mark is code,
 * between backticks.
 */
import { displayTarget, escapeHtml, githubRepository, isNotesSource, isRecord, SUMMARY_END, SUMMARY_START, targetKey } from './shared.ts';

import type { Impact, Summary, Update } from './shared.ts';

export const IMPACTS: Impact[] = ['affected', 'breaking', 'unknown', 'none'];

/** How long the parts of a summary may be, in characters and in entries. */
export const LIMITS = { headline: 200, entry: 300, changes: 8, places: 12 };

/** How long the description of a pull request may be on GitHub, with room left for what a person adds. */
const BODY_LIMIT = 60_000;

/** The words an impact is shown with, in the description and on the page. */
export const IMPACT_LABELS: Record<Impact, string> = {
  affected: 'Needs a change here',
  breaking: 'Breaking changes, none found in use here',
  unknown: 'No release notes read',
  none: 'No breaking change',
};

/**
 * Text on one line: every run of whitespace, and every character that is not shown, becomes
 * one space. The start of an HTML comment is taken apart as well: the markers of this plugin
 * are comments in a description, and a summary must not be able to write one.
 */
export const oneLine = (text: string): string => {
  // Control characters, and the marks that hide text or change its direction. The two
  // that join letters stay: words of some scripts are written with them.
  return text
    .replaceAll(/(?:[\p{Cc}\p{Zl}\p{Zp}]|(?![\u200C\u200D])\p{Cf})+/gu, ' ')
    .replaceAll('<!--', '<! --')
    .replaceAll(/\s+/g, ' ')
    .trim();
};

/** Text on one line, cut to a length. */
export const cut = (text: string, limit: number): string => {
  // By characters, so that one that takes two units is not cut in half.
  const characters = [...oneLine(text)];
  return characters.length <= limit ? characters.join('') : `${characters.slice(0, limit - 1).join('').trimEnd()}…`;
};

const isImpact = (value: unknown): value is Impact => {
  return typeof value === 'string' && (IMPACTS as string[]).includes(value);
};

const texts = (value: unknown, limit: number): string[] => {
  const entries = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  return entries.map((entry) => cut(entry, LIMITS.entry)).filter((entry) => entry !== '').slice(0, limit);
};

/** The versions the updates of a dependency lead to. */
const targetsOf = (updates: Update[], depName: string): string[] => {
  return [...new Set(updates.filter((update) => update.depName === depName).map((update) => targetKey(update)))].toSorted();
};

/**
 * The summaries among what a session or a marker holds, for the updates of an action. What
 * is not a summary, names a dependency the action does not update, or names one twice is
 * left out, and what is too long is cut: neither file is taken at its word.
 */
export const summariesOf = (value: unknown, updates: Update[]): Summary[] => {
  const names = new Set(updates.map((update) => update.depName));
  const summaries: Summary[] = [];
  for (const entry of Array.isArray(value) ? value : []) {
    if (!isRecord(entry) || typeof entry['depName'] !== 'string' || !names.has(entry['depName']) || !isImpact(entry['impact']) || typeof entry['headline'] !== 'string') {
      continue;
    }
    const depName = entry['depName'];
    const headline = cut(entry['headline'], LIMITS.headline);
    if (headline === '' || summaries.some((summary) => summary.depName === depName)) {
      continue;
    }
    const targets = Array.isArray(entry['targets']) ? entry['targets'].filter((target): target is string => typeof target === 'string') : [];
    summaries.push({
      depName,
      impact: entry['impact'],
      headline,
      changes: texts(entry['changes'], LIMITS.changes),
      places: texts(entry['places'], LIMITS.places),
      targets,
      ...(isNotesSource(entry['notesSource']) ? { notesSource: entry['notesSource'] } : {}),
    });
  }
  return summaries;
};

/**
 * The summaries of a pull request that still describe the updates it is rebuilt with: those
 * of a dependency whose updates all lead to a version the summary was written for.
 */
export const carriedSummaries = (value: unknown, updates: Update[]): Summary[] => {
  return summariesOf(value, updates).filter((summary) => {
    const targets = targetsOf(updates, summary.depName);
    return 0 < targets.length && targets.every((target) => summary.targets.includes(target));
  });
};

/** The summaries as they describe the updates of an action now: each with the versions those lead to. */
export const boundSummaries = (value: unknown, updates: Update[]): Summary[] => {
  return summariesOf(value, updates).map((summary) => ({ ...summary, targets: targetsOf(updates, summary.depName) }));
};

/**
 * Reads the summaries a review wrote for the dependencies it looked at, from the text of a
 * file. Unlike `summariesOf`, it says what is wrong, for whoever wrote the file to correct.
 */
export const parseSummaries = (text: string, names: string[], source: string): { summaries: Omit<Summary, 'targets'>[]; problems: string[] } => {
  const problems: string[] = [];
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { summaries: [], problems: [`${source} is not JSON.`] };
  }
  const entries = isRecord(value) ? value['summaries'] : value;
  if (!Array.isArray(entries)) {
    return { summaries: [], problems: [`${source} holds no list under "summaries".`] };
  }
  const summaries: Omit<Summary, 'targets'>[] = [];
  for (const [index, entry] of entries.entries()) {
    const where = `${source}, entry ${index + 1}`;
    if (!isRecord(entry) || typeof entry['depName'] !== 'string') {
      problems.push(`${where}: names no dependency in "depName".`);
      continue;
    }
    const depName = entry['depName'];
    const found: string[] = [];
    if (!names.includes(depName)) {
      found.push(`"${depName}" is not a dependency the review looked at`);
    }
    if (summaries.some((summary) => summary.depName === depName)) {
      found.push(`"${depName}" is summarised twice`);
    }
    if (!isImpact(entry['impact'])) {
      found.push(`"impact" is not one of ${IMPACTS.join(', ')}`);
    }
    if (typeof entry['headline'] !== 'string' || oneLine(entry['headline']) === '') {
      found.push('"headline" is empty');
    } else if (LIMITS.headline < [...oneLine(entry['headline'])].length) {
      found.push(`"headline" is longer than ${LIMITS.headline} characters`);
    }
    for (const [key, limit] of [['changes', LIMITS.changes], ['places', LIMITS.places]] as const) {
      const list = entry[key] ?? [];
      if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) {
        found.push(`"${key}" is not a list of texts`);
      } else if (limit < list.length) {
        found.push(`"${key}" holds more than ${limit} entries`);
      } else if (list.some((item: string) => LIMITS.entry < [...oneLine(item)].length)) {
        found.push(`an entry of "${key}" is longer than ${LIMITS.entry} characters`);
      }
    }
    if (0 < found.length) {
      problems.push(`${where}: ${found.join('; ')}.`);
      continue;
    }
    summaries.push({
      depName,
      impact: entry['impact'] as Impact,
      headline: oneLine(entry['headline'] as string),
      changes: texts(entry['changes'], LIMITS.changes),
      places: texts(entry['places'], LIMITS.places),
    });
  }
  return { summaries, problems };
};

/** Text with the code in it told apart: what stands between two backticks is code. */
export const segments = (text: string): { code: boolean; text: string }[] => {
  const parts = text.split('`');
  // An odd backtick opens nothing: the last part is then text, with the backtick left out.
  const closed = parts.length % 2 === 1;
  return parts
    .map((part, index) => ({ code: index % 2 === 1 && (closed || index < parts.length - 1), text: part }))
    .filter((part) => part.text !== '');
};

/** The text of a summary as HTML: escaped, with its code in `<code>`. */
export const toHtml = (text: string): string => {
  return segments(text).map((part) => (part.code ? `<code>${escapeHtml(part.text)}</code>` : escapeHtml(part.text))).join('');
};

/**
 * Text that GitHub shows as it is written. Its Markdown is escaped, and a character that
 * is not shown is put where GitHub would otherwise make a link of it: after the `@` of a
 * mention, after the `#` or the `GH-` of a reference to an issue, inside the `://` of an
 * address and after a `www`. A summary notifies nobody and leads nowhere. A backtick is
 * escaped as well: the code of a summary is told apart before this, and a name has none.
 */
const plainMarkdown = (text: string): string => {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll(/[\\*_[\]()|~!`]/g, String.raw`\$&`)
    // In one pass: what is put in holds a `#` itself.
    .replaceAll(/[@#]|:(?=\/\/)|\bwww\.|\bGH-(?=\d)/gi, '$&&#8203;');
};

/** The text of a summary as Markdown, with its code in a code span. */
export const toMarkdown = (text: string): string => {
  return segments(text).map((part) => (part.code ? `\`${part.text}\`` : plainMarkdown(part.text))).join('');
};

/** The dependencies of an action in the order they are shown: what needs a look first, and by name within that. */
export const dependencyNames = (updates: Update[], summaries: Summary[]): string[] => {
  const rank = (depName: string): number => {
    // One without a summary is shown as one nobody read the notes of.
    const impact = summaries.find((summary) => summary.depName === depName)?.impact ?? 'unknown';
    return IMPACTS.indexOf(impact);
  };
  return [...new Set(updates.map((update) => update.depName))].toSorted((a, b) => rank(a) - rank(b) || a.localeCompare(b));
};

/** The versions the updates of a dependency lead to, as a title writes them. */
export const targetNames = (updates: Update[], depName: string): string => {
  return [...new Set(updates.filter((update) => update.depName === depName).map((update) => displayTarget(update)))].join(', ');
};

/**
 * The link to the notes a summary was written from: the releases of the repository of its
 * dependency, or its changelog. The address is made here, of the repository Renovate names
 * as the source and of one of a few names, so that it leads to github.com and nowhere else
 * whatever a session holds. Null when no notes were read, or the source is not on GitHub.
 */
export const notesLink = (updates: Update[], summary: Summary | undefined): { url: string; label: string } | null => {
  const repository = updates
    .filter((update) => update.depName === summary?.depName)
    .map((update) => githubRepository(update.sourceUrl))
    .find((candidate) => candidate !== null);
  if (summary?.notesSource === undefined || repository === undefined) {
    return null;
  }
  return summary.notesSource === 'releases'
    ? { url: `https://github.com/${repository}/releases`, label: 'Releases' }
    : { url: `https://github.com/${repository}/blob/HEAD/${summary.notesSource}`, label: summary.notesSource };
};

/**
 * The part of a description that summarises its updates: the link to the page of the pull
 * request when there is one, first and in bold, where a reader finds it, then a line for
 * each dependency, with the link to the notes it was summarised from. Nothing when no
 * update is summarised.
 */
export const summaryBlock = (updates: Update[], summaries: Summary[], report: string | null): string => {
  if (summaries.length === 0) {
    return '';
  }
  const lines = dependencyNames(updates, summaries).map((depName) => {
    const summary = summaries.find((candidate) => candidate.depName === depName);
    const name = `**${plainMarkdown(depName)}** ${plainMarkdown(targetNames(updates, depName))}`;
    if (summary === undefined) {
      return `- ${name}: no summary, its release notes were not read in this run.`;
    }
    const label = summary.impact === 'none' ? '' : `**${IMPACT_LABELS[summary.impact]}.** `;
    const notes = notesLink(updates, summary);
    return `- ${name}: ${label}${toMarkdown(summary.headline)}${notes === null ? '' : ` [${notes.label}](${notes.url})`}`;
  });
  return [
    SUMMARY_START,
    '### What changes',
    ...(report === null ? [] : [`**[Open the details of each update](${report})**: what changed between the versions, and where it bears on this repository. The page is kept as long as the artifacts of the workflow run.`]),
    lines.join('\n'),
    '<sub>Summarised by Claude from the release notes of each dependency, and not checked by anyone: read the notes before relying on a line.</sub>',
    SUMMARY_END,
  ].join('\n\n');
};

/**
 * The summaries a marker can keep without the description growing past what GitHub takes:
 * all of them, then without their points and places, then none. `render` gives the
 * description for a choice.
 */
export const fittingSummaries = (summaries: Summary[], render: (kept: Summary[]) => string): Summary[] => {
  const choices = [summaries, summaries.map((summary) => ({ ...summary, changes: [], places: [] })), []];
  return choices.find((choice) => render(choice).length <= BODY_LIMIT) ?? [];
};
