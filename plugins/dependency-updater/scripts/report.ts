/**
 * Writes the page of a session: what the updates of each pull request change, as their
 * review summarised it. A workflow uploads the page as an artifact that is not put into an
 * archive, and hands the address of that artifact to publish.ts, which links it from the
 * description of each pull request. A description holds one line for each dependency, and
 * the page holds the rest.
 *
 * Usage: node report.ts <session directory> --output <file>
 *
 * It reads the session and nothing else, and needs no token. The page is the template
 * `templates/report.html` with the stylesheet `assets/report.css`, filled in here: whoever
 * prepared the session decides what a summary says, and never what the page is. An action
 * that is not what publish.ts opens a pull request from is left out, every value of the
 * session is written as text, and the page allows itself neither scripts nor requests, so
 * it can be opened whatever the release notes of a dependency said.
 *
 * The file is written only when a pull request of the session has a summary to show. In a
 * workflow, the step gets the output `written`: `true` when there is a file to upload, and
 * `false` otherwise.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { describeChange, errorMessage, isUpdate, readSession, setOutput, slug } from './shared.ts';
import { boundSummaries, dependencyNames, IMPACT_LABELS, IMPACTS, toHtml } from './summaries.ts';
import { fill, html } from './template.ts';

import type { Impact, OpenAction, Session, Summary, Update } from './shared.ts';
import type { Values } from './template.ts';

const USAGE = 'Usage: node report.ts <session directory> --output <file>';

const ROOT = path.join(import.meta.dirname, '..');

/** What the page says of a dependency nobody summarised. */
const NOT_SUMMARISED = 'No summary: the review of this run did not read the release notes of this update.';

/** What kind of pull request an action opens, for the person who decides about it. */
const kindOf = (action: OpenAction): string => {
  if (action.kind === 'group') {
    return action.automerge ? 'Group, merges on its own once its checks pass' : 'Group, does not merge on its own';
  }
  if (action.held === true) {
    return action.needsFix === true ? 'Held back until the code of the repository is changed' : 'Held back for a person to decide';
  }
  return 'Taken out of its group';
};

const distinct = (values: string[]): string[] => [...new Set(values)];

/** The address of the source of a dependency, when it is one a link may lead to. */
const sourceOf = (updates: Update[]): string => {
  const url = updates.find((update) => update.sourceUrl !== null)?.sourceUrl ?? '';
  return /^https:\/\/[^\s"'<>]+$/.test(url) ? url : '';
};

const dependency = (depName: string, updates: Update[], summary: Summary | undefined): Values => {
  const own = updates.filter((update) => update.depName === depName);
  const impact: Impact = summary?.impact ?? 'unknown';
  const list = (texts: string[]): Values[] => texts.map((text) => ({ text: html(toHtml(text)) }));
  return {
    name: depName,
    impact,
    label: IMPACT_LABELS[impact],
    versions: distinct(own.map((update) => describeChange(update))).join(', '),
    types: distinct(own.map((update) => update.updateType)).join(', '),
    headline: html(toHtml(summary?.headline ?? NOT_SUMMARISED)),
    changes: list(summary?.changes ?? []),
    places: list(summary?.places ?? []),
    files: distinct(own.map((update) => update.packageFile)).join(', '),
    sourceUrl: sourceOf(own),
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

/** How many dependencies of each impact there are, the ones with none left out. */
const countsOf = (impacts: Impact[]): Values[] => {
  return IMPACTS
    .map((impact) => ({ impact, count: impacts.filter((candidate) => candidate === impact).length }))
    .filter(({ count }) => 0 < count)
    .map(({ impact, count }) => ({ impact, label: IMPACT_LABELS[impact], count: String(count) }));
};

const page = (session: Session, entries: { action: OpenAction; summaries: Summary[] }[], prepared: Date): string => {
  const impacts: Impact[] = [];
  const pullRequests = entries.map(({ action, summaries }, index): Values => {
    const names = dependencyNames(action.updates, summaries);
    const own = names.map((depName) => summaries.find((summary) => summary.depName === depName)?.impact ?? 'unknown');
    impacts.push(...own);
    return {
      // Its place in the page, which the name of the branch alone may not tell apart.
      anchor: `pull-request-${index + 1}-${slug(action.branch)}`,
      title: action.title,
      kind: kindOf(action),
      branch: action.branch,
      number: typeof action.pullRequest === 'number' ? `#${action.pullRequest}` : '',
      counts: countsOf(own),
      dependencies: names.map((depName) => dependency(depName, action.updates, summaries.find((summary) => summary.depName === depName))),
    };
  });
  return fill(readFileSync(path.join(ROOT, 'templates', 'report.html'), 'utf8'), {
    title: 'Dependency updates',
    repository: session.repository,
    baseRef: session.baseRef,
    prepared: `${prepared.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    // The one value that is not text: the stylesheet of this plugin.
    styles: html(readFileSync(path.join(ROOT, 'assets', 'report.css'), 'utf8')),
    pullRequests,
    legend: countsOf(impacts).map(({ impact, label }) => ({ impact: impact as string, label: label as string })),
  });
};

const main = (): number => {
  try {
    const { values, positionals } = parseArgs({ options: { output: { type: 'string' } }, allowPositionals: true });
    const [target] = positionals;
    if (target === undefined || 1 < positionals.length || values.output === undefined || values.output === '') {
      throw new Error(USAGE);
    }
    const session = readSession(path.resolve(target));
    if (typeof session.repository !== 'string' || typeof session.baseRef !== 'string' || !Array.isArray(session.actions)) {
      throw new TypeError('The session names no repository, no base branch or no actions.');
    }
    const entries = shown(session);
    if (entries.length === 0) {
      setOutput('written', 'false');
      process.stdout.write(`${JSON.stringify({ report: null, reason: 'No pull request of the session has a summary of its updates.' }, null, 2)}\n`);
      return 0;
    }
    const file = path.resolve(values.output);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, page(session, entries, new Date()));
    setOutput('written', 'true');
    process.stdout.write(`${JSON.stringify({ report: file, pullRequests: entries.map(({ action }) => action.title) }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
};

process.exitCode = main();
