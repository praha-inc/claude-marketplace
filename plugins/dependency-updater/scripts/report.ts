/**
 * Writes the page of a pull request: what its updates change, as their review summarised
 * it. The description of the pull request holds one line for each dependency, and the page
 * holds the rest. Each pull request of a session has a page of its own, with its updates
 * and no others.
 *
 * Usage: node report.ts <session directory> --list
 *        node report.ts <session directory> --action <id> --output <directory>
 *
 * - `--list` names the actions of the session that have a page: the ones that open a pull
 *   request with a summary of its updates. In a workflow, the step gets the output
 *   `actions`, their ids as a JSON list, which is what the matrix of the job that writes the
 *   pages runs over. An artifact that is not put into an archive holds one file, so each
 *   page is uploaded by a job of its own.
 * - `--action` writes the page of one of them into the directory, as
 *   `dependency-updates-<id>.html`. In a workflow, the step gets the output `file`, the path
 *   of the page. The artifact takes the name of the file, and publish.ts finds the page of
 *   an action by that name among the artifacts of the run (`--reports`), and links it from
 *   the description of the pull request.
 *
 * It reads the session and nothing else, and needs no token. The page is the template
 * `templates/report.html` with the stylesheet `assets/report.css`, filled in here: whoever
 * prepared the session decides what a summary says, and never what the page is. An action
 * that is not what publish.ts opens a pull request from has no page, every value of the
 * session is written as text, and the page allows itself neither scripts nor requests, so
 * it can be opened whatever the release notes of a dependency said. Run it in a job that
 * the session was not prepared in.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { INVESTIGATION_TITLES, investigationOf, investigationParts } from './investigation.ts';
import { describeChange, errorMessage, isUpdate, readSession, reportName, setOutput } from './shared.ts';
import { boundSummaries, dependencyNames, IMPACT_LABELS, IMPACTS, notesLink, toHtml } from './summaries.ts';
import { fill, html } from './template.ts';

import type { Impact, OpenAction, Session, Summary, Update } from './shared.ts';
import type { Values } from './template.ts';

const USAGE = 'Usage: node report.ts <session directory> --list\n       node report.ts <session directory> --action <id> --output <directory>';

const ROOT = path.join(import.meta.dirname, '..');

/** What the page says of a dependency nobody summarised. */
const NOT_SUMMARISED = 'No summary: the review of this run did not read the release notes of this update.';

/** What kind of pull request an action opens, for the person who decides about it. */
const kindOf = (action: OpenAction): string => {
  if (action.kind === 'group') {
    return action.automerge ? 'Group, merges on its own once its checks pass' : 'Group, does not merge on its own';
  }
  if (action.held === true) {
    if (action.needsFix !== true) {
      return 'Held back for a person to decide';
    }
    // A pull request that is rebuilt after its fix was pushed says what the fix changed, and so that it is made.
    return investigationOf(action.investigation)?.kind === 'fix'
      ? 'Held back until the code of the repository was changed, which a fix has done'
      : 'Held back until the code of the repository is changed';
  }
  return 'Taken out of its group';
};

const distinct = (values: string[]): string[] => [...new Set(values)];

/** The address of the source of a dependency, when it is one a link may lead to. */
const sourceOf = (updates: Update[]): string => {
  const url = updates.find((update) => update.sourceUrl !== null)?.sourceUrl ?? '';
  return /^https:\/\/[^\s"'<>]+$/.test(url) ? url : '';
};

const dependency = (depName: string, anchor: string, updates: Update[], summary: Summary | undefined): Values => {
  const own = updates.filter((update) => update.depName === depName);
  const list = (texts: string[]): Values[] => texts.map((text) => ({ text: html(toHtml(text)) }));
  const notes = notesLink(updates, summary);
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

/**
 * Whether an action is one publish.ts opens a pull request for, with what the page shows of
 * it as the session should hold it. The session is written by the job before this one, so
 * what it holds is checked here as publish.ts checks it, and an action that fails is left
 * out of the page as it is left without a pull request.
 */
const isShown = (action: Session['actions'][number]): action is OpenAction => {
  const candidate: Record<string, unknown> = action;
  return candidate['type'] === 'open'
    && candidate['status'] === 'prepared'
    && typeof candidate['title'] === 'string'
    && candidate['title'].trim() !== ''
    && typeof candidate['branch'] === 'string'
    && Array.isArray(candidate['updates'])
    && 0 < candidate['updates'].length
    && candidate['updates'].every((update) => isUpdate(update));
};

/** The pull requests of a session that have a summary to show, each with the summaries of its updates. */
const shown = (session: Session): { action: OpenAction; summaries: Summary[] }[] => {
  return session.actions
    .filter((action) => isShown(action))
    .map((action) => ({ action, summaries: boundSummaries(action.summaries, action.updates) }))
    .filter(({ summaries }) => 0 < summaries.length);
};

/** The marks whose dependencies are shown in full: the ones a reader has to look at. The others are folded to a line. */
const OPEN = new Set<Impact>(['affected', 'breaking']);

/**
 * The dependencies of a pull request by their mark, what needs a look first, and a mark
 * without any left out. One without a summary is shown as one nobody read the notes of.
 */
const sectionsOf = (updates: Update[], summaries: Summary[]): Values[] => {
  const summaryOf = (depName: string): Summary | undefined => summaries.find((summary) => summary.depName === depName);
  const names = dependencyNames(updates, summaries);
  return IMPACTS
    .map((impact) => ({ impact, names: names.filter((depName) => (summaryOf(depName)?.impact ?? 'unknown') === impact) }))
    .filter((section) => 0 < section.names.length)
    .map((section) => ({
      impact: section.impact,
      label: IMPACT_LABELS[section.impact],
      count: String(section.names.length),
      open: OPEN.has(section.impact) ? 'open' : '',
      dependencies: section.names.map((depName) => dependency(depName, `dependency-${names.indexOf(depName) + 1}`, updates, summaryOf(depName))),
    }));
};

const page = (session: Session, action: OpenAction, summaries: Summary[], prepared: Date): string => {
  // What was found out about the update of an isolated pull request, part by part, each sentence as text.
  const investigation = action.kind === 'isolated' ? investigationOf(action.investigation) : null;
  return fill(readFileSync(path.join(ROOT, 'templates', 'report.html'), 'utf8'), {
    title: action.title,
    repository: session.repository,
    number: typeof action.pullRequest === 'number' ? `#${action.pullRequest}` : '',
    branch: action.branch,
    baseRef: session.baseRef,
    kind: kindOf(action),
    prepared: `${prepared.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    // The one value that is not text: the stylesheet of this plugin.
    styles: html(readFileSync(path.join(ROOT, 'assets', 'report.css'), 'utf8')),
    investigationTitle: investigation === null ? '' : INVESTIGATION_TITLES[investigation.kind],
    investigation: investigation === null ? [] : investigationParts(investigation).map(({ title, entries }) => ({ title, entries: entries.map((entry) => ({ text: html(toHtml(entry)) })) })),
    sections: sectionsOf(action.updates, summaries),
  });
};

const main = (): number => {
  try {
    const { values, positionals } = parseArgs({
      options: { list: { type: 'boolean', default: false }, action: { type: 'string' }, output: { type: 'string' } },
      allowPositionals: true,
    });
    const [target] = positionals;
    const one = values.action !== undefined && values.action !== '' && values.output !== undefined && values.output !== '';
    if (target === undefined || 1 < positionals.length || values.list === one || (values.list && (values.action !== undefined || values.output !== undefined))) {
      throw new Error(USAGE);
    }
    const session = readSession(path.resolve(target));
    if (typeof session.repository !== 'string' || typeof session.baseRef !== 'string' || !Array.isArray(session.actions)) {
      throw new TypeError('The session names no repository, no base branch or no actions.');
    }
    const entries = shown(session);
    if (values.list) {
      setOutput('actions', JSON.stringify(entries.map(({ action }) => action.id)));
      process.stdout.write(`${JSON.stringify({ pages: entries.map(({ action }) => ({ action: action.id, pullRequest: action.title, file: reportName(action.id) })) }, null, 2)}\n`);
      return 0;
    }
    const entry = entries.find(({ action }) => action.id === values.action);
    if (entry === undefined) {
      throw new Error(`The session has no page for the action "${values.action}": it is not one that opens a pull request with a summary of its updates. Run this with --list for the ones that are.`);
    }
    const directory = path.resolve(values.output as string);
    // The name is made of the id of the action, which the session is only read with as `a` and a number.
    const file = path.join(directory, reportName(entry.action.id));
    mkdirSync(directory, { recursive: true });
    writeFileSync(file, page(session, entry.action, entry.summaries, new Date()));
    setOutput('file', file);
    process.stdout.write(`${JSON.stringify({ report: file, pullRequest: entry.action.title }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

process.exitCode = main();
