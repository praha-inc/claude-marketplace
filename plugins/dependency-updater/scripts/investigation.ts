/**
 * What was found out about the update of an isolated pull request, for the person who
 * decides about it: why its review held it back, or what broke the checks with it and what
 * was changed for that. It is written in parts that are the same for every pull request, so
 * that one reads like the next, and it is shown in the description of the pull request and
 * on its page.
 *
 * Whoever looked into the update writes it, in a session that reads release notes and logs.
 * So it is taken as summaries are: only the parts that are named here, each a list of
 * sentences of a length, and every sentence is written as text wherever it is shown. In
 * Markdown it links nothing and mentions nobody, and in HTML it is escaped.
 */
import { INVESTIGATION_END, INVESTIGATION_START, isRecord } from './shared.ts';
import { cut, oneLine, toMarkdown } from './summaries.ts';

import type { Investigation, InvestigationKind } from './shared.ts';

/** How long a sentence may be, in characters, and how many a part may hold. */
export const INVESTIGATION_LIMITS = { entry: 400, entries: 8 };

type Part = { key: string; title: string; required: boolean };

/** What an investigation of each kind is headed with, in the description and on the page. */
export const INVESTIGATION_TITLES: Record<InvestigationKind, string> = {
  hold: 'Why this update is held back',
  fix: 'What broke, and what was changed for it',
};

/**
 * The parts of an investigation of each kind, in the order they are shown. One that is
 * required is what a reader cannot decide without.
 */
export const INVESTIGATION_PARTS: Record<InvestigationKind, Part[]> = {
  hold: [
    { key: 'found', title: 'What was found', required: true },
    { key: 'places', title: 'Where in this repository', required: false },
    { key: 'needed', title: 'What has to be decided or changed', required: true },
    { key: 'options', title: 'What can be done', required: false },
    { key: 'looked', title: 'What was looked at', required: false },
  ],
  fix: [
    { key: 'problem', title: 'What was wrong', required: true },
    { key: 'cause', title: 'The cause', required: true },
    { key: 'changed', title: 'What was changed', required: false },
    { key: 'verified', title: 'How it was verified', required: false },
    { key: 'unverified', title: 'What was not verified', required: false },
    { key: 'approval', title: 'The verdict on the change', required: false },
    { key: 'left', title: 'What is left to do', required: false },
    { key: 'looked', title: 'What was looked at', required: false },
  ],
};

const isKind = (value: unknown): value is InvestigationKind => value === 'hold' || value === 'fix';

const entriesOf = (value: unknown): string[] => {
  const entries = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  return entries.map((entry) => cut(entry, INVESTIGATION_LIMITS.entry)).filter((entry) => entry !== '').slice(0, INVESTIGATION_LIMITS.entries);
};

/**
 * The investigation a session or a marker holds, or null when it holds none. What is not a
 * part of its kind is left out, and what is too long is cut: neither file is taken at its
 * word.
 */
export const investigationOf = (value: unknown): Investigation | null => {
  if (!isRecord(value) || !isKind(value['kind']) || !isRecord(value['parts'])) {
    return null;
  }
  const given = value['parts'];
  const parts: Record<string, string[]> = {};
  for (const { key } of INVESTIGATION_PARTS[value['kind']]) {
    const entries = entriesOf(given[key]);
    if (0 < entries.length) {
      parts[key] = entries;
    }
  }
  return Object.keys(parts).length === 0 ? null : { kind: value['kind'], parts };
};

/**
 * Reads the investigation whoever looked into an update wrote, from the text of a file.
 * Unlike `investigationOf`, it says what is wrong, for whoever wrote the file to correct.
 */
export const parseInvestigation = (text: string, kind: InvestigationKind, source: string): { investigation: Investigation | null; problems: string[] } => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { investigation: null, problems: [`${source} is not JSON.`] };
  }
  if (!isRecord(value)) {
    return { investigation: null, problems: [`${source} is not an object with the parts of an investigation.`] };
  }
  const known = INVESTIGATION_PARTS[kind];
  const problems: string[] = [];
  for (const key of Object.keys(value).filter((name) => !known.some((part) => part.key === name))) {
    problems.push(`"${key}" is not a part of it. The parts: ${known.map((part) => part.key).join(', ')}.`);
  }
  const parts: Record<string, string[]> = {};
  for (const { key, required } of known) {
    const list = value[key] ?? [];
    if (!Array.isArray(list) || list.some((entry) => typeof entry !== 'string')) {
      problems.push(`"${key}" is not a list of sentences.`);
      continue;
    }
    const entries = (list as string[]).map((entry) => oneLine(entry)).filter((entry) => entry !== '');
    if (required && entries.length === 0) {
      problems.push(`"${key}" is empty, and a reader cannot decide without it.`);
    }
    if (INVESTIGATION_LIMITS.entries < entries.length) {
      problems.push(`"${key}" holds more than ${INVESTIGATION_LIMITS.entries} sentences. Say it in fewer, or leave out what a reader does not need.`);
    }
    if (entries.some((entry) => INVESTIGATION_LIMITS.entry < [...entry].length)) {
      problems.push(`A sentence of "${key}" is longer than ${INVESTIGATION_LIMITS.entry} characters. Split it.`);
    }
    if (0 < entries.length) {
      parts[key] = entries;
    }
  }
  return 0 < problems.length
    ? { investigation: null, problems: problems.map((problem) => `${source}: ${problem}`) }
    : { investigation: { kind, parts }, problems: [] };
};

/** The parts an investigation holds, with their titles, in the order they are shown. */
export const investigationParts = (investigation: Investigation): { title: string; entries: string[] }[] => {
  return INVESTIGATION_PARTS[investigation.kind].flatMap(({ key, title }) => {
    const entries = investigation.parts[key] ?? [];
    return entries.length === 0 ? [] : [{ title, entries }];
  });
};

/**
 * An investigation as Markdown, each sentence as text: for a description, between its markers,
 * and for a comment. It ends by saying who wrote it, as the summaries do: a reader decides
 * from it, and nobody has checked it.
 */
export const investigationMarkdown = (investigation: Investigation): string => {
  return [
    `### ${INVESTIGATION_TITLES[investigation.kind]}`,
    ...investigationParts(investigation).flatMap(({ title, entries }) => [`**${title}**`, entries.map((entry) => `- ${toMarkdown(entry)}`).join('\n')]),
    '<sub>Written by Claude from what it looked into, and not checked by anyone: look at the places it names before relying on it.</sub>',
  ].join('\n\n');
};

/** The part of a description that holds its investigation, which publish.ts writes anew each time. Nothing when there is none. */
export const investigationBlock = (investigation: Investigation | null): string => {
  return investigation === null ? '' : [INVESTIGATION_START, investigationMarkdown(investigation), INVESTIGATION_END].join('\n\n');
};

/**
 * An investigation as it was written, for a session that goes on from it: the `fix` skill
 * starts from what the review found. Read there as findings, like everything a session reads.
 */
export const investigationText = (investigation: Investigation): string => {
  return investigationParts(investigation).map(({ title, entries }) => [`## ${title}`, ...entries.map((entry) => `- ${entry}`)].join('\n')).join('\n\n');
};
