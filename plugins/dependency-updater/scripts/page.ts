/**
 * Writes the page of a pull request: what its updates change, as the readers of their
 * release notes summarised it. The description of the pull request holds one line for each
 * dependency, and the page holds the rest: the points and places of every summary, the
 * history of an individual pull request, and the suggestions.
 *
 * publish.ts writes it when it opens the pull request, and publishes it as an artifact of
 * the pull request.
 *
 * The page is the template `templates/report.html` with the stylesheet `assets/report.css`,
 * filled in here: whoever wrote a summary decides what it says, and never what the page is.
 * Every value is written as text, and the page allows itself neither scripts nor requests,
 * so it can be opened whatever the release notes of a dependency said.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { detailsParts, HISTORY_TITLE } from './details.ts';
import { describeChange, isReason } from './shared.ts';
import { dependencyNames, IMPACT_LABELS, IMPACTS, notesLink } from './summaries.ts';
import { fill, html } from './template.ts';
import { toHtml } from './text.ts';

import type { Details } from './details.ts';
import type { Impact, PullRequestData, Reason, Run, Update } from './shared.ts';
import type { Suggestion, Summary } from './summaries.ts';
import type { Values } from './template.ts';

const ROOT = path.join(import.meta.dirname, '..');

/** What the page says of a dependency nobody summarised. */
const NOT_SUMMARISED = '要約はありません。この実行では、この更新のリリースノートを読んでいません。';

/** Why an individual pull request is one, in the words its page starts with. */
const REASON_WORDS: Record<Reason, string> = {
  failed: 'グループから取り出した更新です。この更新で、リポジトリのスクリプトが失敗しました。',
  implicit: 'グループから取り出した更新です。更新が届かない場所にも、同じバージョンが書かれています。',
  breaking: 'グループから取り出した更新です。コードを壊す変更が、このリポジトリに当てはまります。',
  deprecated: 'グループから取り出した更新です。このリポジトリが使っているものが、非推奨になります。',
  improvement: 'グループから取り出した更新です。新しいバージョンで、このリポジトリのコードをより良く書けるようになります。更新そのものに問題はありません。',
  decision: 'グループから取り出した更新で、判断を待っています。リポジトリが、このままでは更新しないように指定しています。',
  requested: '人の依頼で、グループから取り出した更新です。',
};

/** What kind of pull request it is, for the person who decides about it. */
const kindOf = (data: PullRequestData): string => {
  if (data.kind === 'group') {
    return data.automerge.wanted ? 'グループです。チェックが通ると、自動でマージされます。' : 'グループです。自動ではマージされません。';
  }
  // The reason is read from the data, which may name one this plugin does not know.
  return `${REASON_WORDS[isReason(data.reason) ? data.reason : 'requested']}${data.unresolved ? 'リポジトリのスクリプトは、まだ通っていません。' : ''}`;
};

const distinct = (values: string[]): string[] => [...new Set(values)];

/** The address of the source of a dependency, when it is one a link may lead to. */
const sourceOf = (updates: Update[]): string => {
  const url = updates.find((update) => update.sourceUrl !== null)?.sourceUrl ?? '';
  return /^https:\/\/[^\s"'<>]+$/.test(url) ? url : '';
};

const list = (texts: string[]): Values[] => texts.map((text) => ({ text: html(toHtml(text)) }));

const dependency = (data: PullRequestData, depName: string, anchor: string, summary: Summary | undefined): Values => {
  const own = data.updates.filter((update) => update.depName === depName);
  const notes = notesLink(data, depName);
  return {
    // Where a link of the page leads to it: a number, and never its name.
    anchor,
    name: depName,
    versions: distinct(own.map((update) => describeChange(update))).join(', '),
    types: distinct(own.map((update) => update.updateType)).join(', '),
    headline: html(toHtml(summary?.headline ?? NOT_SUMMARISED)),
    changes: list(summary?.changes ?? []),
    places: list(summary?.places ?? []),
    files: distinct(own.map((update) => update.packageFile)).join(', '),
    sourceUrl: sourceOf(own),
    notesUrl: notes?.url ?? '',
    notesLabel: notes?.label ?? '',
  };
};

/** The marks whose dependencies are shown in full: the ones a reader has to look at. The others are folded to a line. */
const OPEN = new Set<Impact>(['affected', 'breaking']);

/**
 * The dependencies of a pull request by their mark, what needs a look first, and a mark
 * without any left out. One without a summary is shown as one nobody read the notes of.
 */
const sectionsOf = (data: PullRequestData, summaries: Summary[]): Values[] => {
  const summaryOf = (depName: string): Summary | undefined => summaries.find((summary) => summary.depName === depName);
  const names = dependencyNames(data.updates, summaries);
  return IMPACTS
    .map((impact) => ({ impact, names: names.filter((depName) => (summaryOf(depName)?.impact ?? 'unknown') === impact) }))
    .filter((section) => 0 < section.names.length)
    .map((section) => ({
      impact: section.impact,
      label: IMPACT_LABELS[section.impact],
      count: String(section.names.length),
      open: OPEN.has(section.impact) ? 'open' : '',
      dependencies: section.names.map((depName) => dependency(data, depName, `dependency-${names.indexOf(depName) + 1}`, summaryOf(depName))),
    }));
};

/** The suggestions of a pull request, those of one dependency together. */
const suggestionsOf = (suggestions: Suggestion[]): Values[] => {
  return distinct(suggestions.map((suggestion) => suggestion.depName)).map((depName) => ({
    name: depName,
    entries: list(suggestions.filter((suggestion) => suggestion.depName === depName).map((suggestion) => suggestion.text)),
  }));
};

export const renderPage = (session: Run, data: PullRequestData, read: { summaries: Summary[]; suggestions: Suggestion[]; details: Details }, prepared: Date): string => {
  return fill(readFileSync(path.join(ROOT, 'templates', 'report.html'), 'utf8'), {
    title: data.title,
    repository: session.repository,
    number: data.pullRequest === null ? '' : `#${data.pullRequest}`,
    branch: data.branch,
    baseRef: session.baseRef,
    kind: kindOf(data),
    prepared: `${prepared.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    // The one value that is not text: the stylesheet of this plugin.
    styles: html(readFileSync(path.join(ROOT, 'assets', 'report.css'), 'utf8')),
    historyTitle: HISTORY_TITLE,
    history: data.kind === 'individual' ? detailsParts(read.details).map(({ title, entries }) => ({ title, entries: list(entries) })) : [],
    sections: sectionsOf(data, read.summaries),
    suggestions: suggestionsOf(read.suggestions),
  });
};
