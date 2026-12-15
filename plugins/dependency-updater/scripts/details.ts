/**
 * The history of a pull request, for the person who decides about it: why a dependency is
 * in a pull request of its own, what was wrong, what was changed for it, and what is left.
 * It is written in parts that are the same for every pull request, so that one reads like
 * the next, and it is shown in the description of the pull request, in comments and on its
 * page.
 *
 * Whoever did the work writes it, in a session that reads release notes and logs. So only
 * the parts that are named here are taken, each a list of sentences of a length, and
 * text.ts says how a sentence is shown.
 */
import { existsSync, readFileSync } from 'node:fs';

import { filesOf, isRecord } from './shared.ts';
import { cut, lengthOf, oneLine, toMarkdown } from './text.ts';

/** The sentences of each part, by the key of the part. */
export type Details = Record<string, string[]>;

/** How long a sentence may be, in characters, and how many a part may hold. */
export const DETAILS_LIMITS = { entry: 400, entries: 8 };

/** The title a history is shown under, in the description of a pull request and on its page. */
export const HISTORY_TITLE = 'このPRの経緯';

/** The parts of a history, in the order they are shown. The titles are read by people, so they are Japanese like everything this plugin writes for them. */
export const DETAILS_PARTS = [
  { key: 'reason', title: '個別のPRにした理由' },
  { key: 'problem', title: '問題' },
  { key: 'cause', title: '原因' },
  { key: 'changed', title: '変更したこと' },
  { key: 'verified', title: '確認したこと' },
  { key: 'review', title: 'レビューの結果' },
  { key: 'left', title: '残っている作業' },
] as const;

export type DetailsKey = (typeof DETAILS_PARTS)[number]['key'];

/**
 * Reads the history whoever did the work wrote, from the text of a file. What can be shown
 * is returned cut to its limits, and what is wrong is said in `problems`, for whoever wrote
 * the file to correct. `required` are the parts a reader cannot decide without.
 */
export const parseDetails = (text: string, required: DetailsKey[], source: string): { details: Details; problems: string[] } => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { details: {}, problems: [`${source} is not JSON.`] };
  }
  if (!isRecord(value)) {
    return { details: {}, problems: [`${source} is not an object with the parts of a history.`] };
  }
  const problems: string[] = [];
  for (const key of Object.keys(value).filter((name) => !DETAILS_PARTS.some((part) => part.key === name))) {
    problems.push(`"${key}" is not a part of it. The parts: ${DETAILS_PARTS.map((part) => part.key).join(', ')}.`);
  }
  const details: Details = {};
  for (const { key } of DETAILS_PARTS) {
    const list = value[key] ?? [];
    if (!Array.isArray(list) || list.some((entry) => typeof entry !== 'string')) {
      problems.push(`"${key}" is not a list of sentences.`);
      continue;
    }
    const entries = (list as string[]).map((entry) => oneLine(entry)).filter((entry) => entry !== '');
    if (required.includes(key) && entries.length === 0) {
      problems.push(`"${key}" is empty, and a reader cannot decide without it.`);
    }
    if (DETAILS_LIMITS.entries < entries.length) {
      problems.push(`"${key}" holds more than ${DETAILS_LIMITS.entries} sentences. Say it in fewer, or leave out what a reader does not need.`);
    }
    if (entries.some((entry) => DETAILS_LIMITS.entry < lengthOf(entry))) {
      problems.push(`A sentence of "${key}" is longer than ${DETAILS_LIMITS.entry} characters. Split it.`);
    }
    if (0 < entries.length) {
      details[key] = entries.slice(0, DETAILS_LIMITS.entries).map((entry) => cut(entry, DETAILS_LIMITS.entry));
    }
  }
  return { details, problems: problems.map((problem) => `${source}: ${problem}`) };
};

/** The history of a pull request directory, with what is wrong with its file. Empty when there is no file. */
export const readDetails = (root: string, name: string, required: DetailsKey[] = []): { details: Details; problems: string[] } => {
  const { details: file } = filesOf(root, name);
  if (!existsSync(file)) {
    return {
      details: {},
      problems: required.length === 0 ? [] : [`details.json is not there. Write the history of the pull request into ${file}, as JSON with these parts, each a list of sentences: ${DETAILS_PARTS.map((part) => `"${part.key}"${required.includes(part.key) ? ' (required)' : ''}`).join(', ')}.`],
    };
  }
  return parseDetails(readFileSync(file, 'utf8'), required, 'details.json');
};

/** The parts a history holds, with their titles, in the order they are shown. */
export const detailsParts = (details: Details): { title: string; entries: string[] }[] => {
  return DETAILS_PARTS.flatMap(({ key, title }) => {
    const entries = details[key] ?? [];
    return entries.length === 0 ? [] : [{ title, entries }];
  });
};

export const hasDetails = (details: Details): boolean => 0 < detailsParts(details).length;

/**
 * A history as Markdown, each sentence as text. It ends by saying who wrote it, as the
 * summaries do: a reader decides from it, and nobody has checked it.
 */
export const detailsMarkdown = (details: Details): string => {
  return [
    ...detailsParts(details).flatMap(({ title, entries }) => [`**${title}**`, entries.map((entry) => `- ${toMarkdown(entry)}`).join('\n')]),
    '<sub>Claudeが調べた内容から書いたもので、誰も確認していません。内容に頼る前に、挙げられている箇所を見てください。</sub>',
  ].join('\n\n');
};
