/**
 * What the updates of a pull request change, as the readers of their release notes
 * summarised it, and what they suggest: how both are read from the files the readers wrote,
 * and how a summary is written into the description of a pull request.
 *
 * Nothing here acts on the text, and nothing is decided from it: text.ts says how it is
 * shown. What a summary describes and where its notes were read comes from the data of the
 * pull request, and never from what a summary says.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { BLOCKS, changelogUrl, displayTarget, filesOf, githubRepository, isChangelogPath, isRecord } from './shared.ts';
import { cut, lengthOf, plainMarkdown, toMarkdown } from './text.ts';

import type { Impact, PullRequestData, Update } from './shared.ts';

export type Summary = {
  depName: string;
  impact: Impact;
  /** One sentence: what the update brings to this repository. */
  headline: string;
  /** What changed between the two versions, the changes that break code first. */
  changes: string[];
  /** For `affected`, and for a dependency that leaves its group for an improvement: where the repository uses what changed, and what has to change there or what it becomes. */
  places: string[];
};

/** Something a dependency added that the repository may want, and that nothing is rewritten for. Shown on the page, and acted on by nobody. */
export type Suggestion = {
  depName: string;
  text: string;
};

export const IMPACTS: Impact[] = ['affected', 'breaking', 'unknown', 'none'];

/** How long the parts of a summary may be, in characters and in entries, and how many suggestions a pull request shows. */
export const LIMITS = { headline: 200, entry: 300, changes: 8, places: 12, suggestions: 8 };

/** The words an impact is shown with, in the description and on the page. */
export const IMPACT_LABELS: Record<Impact, string> = {
  affected: 'このリポジトリで変更が必要',
  breaking: '破壊的変更あり（このリポジトリでの使用は見つからず）',
  unknown: 'リリースノートを読んでいない',
  none: '破壊的変更なし',
};

/**
 * The line of a description that says how many dependencies it leaves out, as it is written
 * now and as it was written in English before: a pull request that takes dependencies out
 * of another one does not take this line along.
 */
export const LEFT_OUT = /^(?:説明が長くなるため、残り\d+件の依存関係は|\d+ more .* left out here)/;

const isImpact = (value: unknown): value is Impact => {
  return typeof value === 'string' && (IMPACTS as string[]).includes(value);
};

const texts = (value: unknown, limit: number): string[] => {
  const entries = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  return entries.map((entry) => cut(entry, LIMITS.entry)).filter((entry) => entry !== '').slice(0, limit);
};

type Parsed = { summaries: Summary[]; suggestions: Suggestion[]; problems: string[] };

/**
 * Reads what one reader wrote, from the text of its file. What can be shown is returned cut
 * to its limits, and what is wrong is said in `problems`, for whoever wrote the file to
 * correct: finish.ts refuses a file with problems, and publish.ts shows what can be shown.
 */
export const parseSummaries = (text: string, names: string[], source: string): Parsed => {
  const parsed: Parsed = { summaries: [], suggestions: [], problems: [] };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ...parsed, problems: [`${source} is not JSON.`] };
  }
  const entries = isRecord(value) ? value['summaries'] : value;
  if (!Array.isArray(entries)) {
    return { ...parsed, problems: [`${source} holds no list under "summaries".`] };
  }
  for (const [index, entry] of entries.entries()) {
    const where = `${source}, summary ${index + 1}`;
    if (!isRecord(entry) || typeof entry['depName'] !== 'string') {
      parsed.problems.push(`${where}: names no dependency in "depName".`);
      continue;
    }
    const depName = entry['depName'];
    const found: string[] = [];
    if (!names.includes(depName)) {
      found.push(`"${depName}" is not a dependency of this pull request`);
    }
    if (parsed.summaries.some((summary) => summary.depName === depName)) {
      found.push(`"${depName}" is summarised twice`);
    }
    if (!isImpact(entry['impact'])) {
      found.push(`"impact" is not one of ${IMPACTS.join(', ')}`);
    }
    if (typeof entry['headline'] !== 'string' || lengthOf(entry['headline']) === 0) {
      found.push('"headline" is empty');
    } else if (LIMITS.headline < lengthOf(entry['headline'])) {
      found.push(`"headline" is longer than ${LIMITS.headline} characters`);
    }
    for (const [key, limit] of [['changes', LIMITS.changes], ['places', LIMITS.places]] as const) {
      const list = entry[key] ?? [];
      if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) {
        found.push(`"${key}" is not a list of texts`);
      } else if (limit < list.length) {
        found.push(`"${key}" holds more than ${limit} entries`);
      } else if (list.some((item: string) => LIMITS.entry < lengthOf(item))) {
        found.push(`an entry of "${key}" is longer than ${LIMITS.entry} characters`);
      }
    }
    if (0 < found.length) {
      parsed.problems.push(`${where}: ${found.join('; ')}.`);
    }
    // Shown all the same where it can be: what is too long is cut.
    if (names.includes(depName) && isImpact(entry['impact']) && typeof entry['headline'] === 'string' && lengthOf(entry['headline']) !== 0 && !parsed.summaries.some((summary) => summary.depName === depName)) {
      parsed.summaries.push({
        depName,
        impact: entry['impact'],
        headline: cut(entry['headline'], LIMITS.headline),
        changes: texts(entry['changes'], LIMITS.changes),
        places: texts(entry['places'], LIMITS.places),
      });
    }
  }

  const suggested = isRecord(value) ? (value['suggestions'] ?? []) : [];
  if (!Array.isArray(suggested)) {
    parsed.problems.push(`${source}: "suggestions" is not a list.`);
    return parsed;
  }
  for (const [index, entry] of suggested.entries()) {
    const where = `${source}, suggestion ${index + 1}`;
    if (!isRecord(entry) || typeof entry['depName'] !== 'string' || typeof entry['text'] !== 'string' || lengthOf(entry['text']) === 0) {
      parsed.problems.push(`${where}: names no dependency in "depName", or says nothing in "text".`);
      continue;
    }
    if (!names.includes(entry['depName'])) {
      parsed.problems.push(`${where}: "${entry['depName']}" is not a dependency of this pull request.`);
      continue;
    }
    if (LIMITS.entry < lengthOf(entry['text'])) {
      parsed.problems.push(`${where}: "text" is longer than ${LIMITS.entry} characters.`);
    }
    parsed.suggestions.push({ depName: entry['depName'], text: cut(entry['text'], LIMITS.entry) });
  }
  return parsed;
};

/** The files the readers of a pull request directory wrote, in the order of their names. */
export const summaryFiles = (root: string, name: string): string[] => {
  const { summaries } = filesOf(root, name);
  if (!existsSync(summaries)) {
    return [];
  }
  return readdirSync(summaries).filter((file) => file.endsWith('.json')).toSorted().map((file) => path.join(summaries, file));
};

/**
 * Everything the readers wrote for a pull request directory: its summaries, one for a
 * dependency, its suggestions, as many as a pull request shows, what is wrong with the
 * files, and the dependencies nobody summarised.
 */
export const readSummaries = (root: string, data: PullRequestData): Parsed & { missing: string[] } => {
  const names = [...new Set(data.updates.map((update) => update.depName))];
  const all: Parsed = { summaries: [], suggestions: [], problems: [] };
  for (const file of summaryFiles(root, data.name)) {
    const parsed = parseSummaries(readFileSync(file, 'utf8'), names, path.basename(file));
    for (const summary of parsed.summaries) {
      if (all.summaries.some((known) => known.depName === summary.depName)) {
        all.problems.push(`${path.basename(file)}: "${summary.depName}" is summarised in another file as well.`);
      } else {
        all.summaries.push(summary);
      }
    }
    all.suggestions.push(...parsed.suggestions);
    all.problems.push(...parsed.problems);
  }
  if (LIMITS.suggestions < all.suggestions.length) {
    all.problems.push(`The pull request has ${all.suggestions.length} suggestions, and shows ${LIMITS.suggestions} at most. Keep the ones that matter most.`);
  }
  return {
    ...all,
    suggestions: all.suggestions.slice(0, LIMITS.suggestions),
    missing: names.filter((depName) => !all.summaries.some((summary) => summary.depName === depName)),
  };
};

/** The dependencies of a pull request in the order they are shown: what needs a look first, and by name within that. */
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
 * The link to the notes of a dependency: the releases of its repository, or its changelog.
 * The address is made here, of the repository Renovate names as the source and of the path
 * of a changelog, which is plain names of directories and one of a few names of a file, so
 * that it leads to github.com and nowhere else whatever a file holds. Null when no notes
 * were read, or the source is not on GitHub.
 */
export const notesLink = (data: PullRequestData, depName: string): { url: string; label: string } | null => {
  const repository = data.updates
    .filter((update) => update.depName === depName)
    .map((update) => githubRepository(update.sourceUrl))
    .find((candidate) => candidate !== null);
  const source = data.notes.find((entry) => entry.depName === depName && entry.source !== null)?.source;
  if (source === undefined || source === null || repository === undefined) {
    return null;
  }
  if (source === 'releases') {
    return { url: `https://github.com/${repository}/releases`, label: 'リリース' };
  }
  return isChangelogPath(source) ? { url: changelogUrl(repository, source), label: source } : null;
};

/**
 * The part of a description that summarises its updates: the link to the page of the pull
 * request when there is one, first and in bold, where a reader finds it, then a line for
 * each dependency, with the link to the notes it was summarised from. `only` keeps the
 * lines to the impacts a reader has to look at, for a description that would grow too long.
 */
export const summaryBlock = (data: PullRequestData, summaries: Summary[], page: string | null, only: Impact[] = IMPACTS): string => {
  const names = dependencyNames(data.updates, summaries);
  const shown = names.filter((depName) => only.includes(summaries.find((summary) => summary.depName === depName)?.impact ?? 'unknown'));
  const lines = shown.map((depName) => {
    const summary = summaries.find((candidate) => candidate.depName === depName);
    const name = `**${plainMarkdown(depName)}** ${plainMarkdown(targetNames(data.updates, depName))}`;
    if (summary === undefined) {
      return `- ${name}: 要約はありません。この実行では、リリースノートを読んでいません。`;
    }
    const label = summary.impact === 'none' ? '' : `**${IMPACT_LABELS[summary.impact]}。** `;
    const notes = notesLink(data, depName);
    return `- ${name}: ${label}${toMarkdown(summary.headline)}${notes === null ? '' : ` [${notes.label}](${notes.url})`}`;
  });
  const left = names.length - shown.length;
  return [
    BLOCKS.summary[0],
    '### 変更の内容',
    // The Artifacts tab is a preview a reader turns on for their account. Without it, GitHub leads the link back to the pull request, without a word.
    ...(page === null ? [] : [`**[各更新の詳細を開く](${page})**: バージョンの間で何が変わったか、このリポジトリのどこに関係するかを載せています。このPRのArtifactsタブにあるページです。開けないときは、GitHubのFeature previewで「Pull Request Artifacts」を有効にしてください。`]),
    ...(lines.length === 0 ? [] : [lines.join('\n')]),
    ...(left === 0 ? [] : [`説明が長くなるため、残り${left}件の依存関係はここでは省いています${page === null ? '' : '（ページには載っています）'}。`]),
    '<sub>Claudeが各依存関係のリリースノートから要約したもので、誰も確認していません。内容に頼る前に、ノートを読んでください。</sub>',
    BLOCKS.summary[1],
  ].join('\n\n');
};
