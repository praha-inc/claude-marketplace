/**
 * Names the pull request directories of a run that have a page, for the matrix of the job
 * that uploads the pages: an artifact that is not put into an archive holds one file, so
 * each page is uploaded by a job of its own.
 *
 * Usage: node pages.ts
 *
 * In a workflow, the step gets the output `names`, the names as a JSON list, and `count`.
 * The page of a name is `<data directory>/<name>/dependency-updates-<name>.html`.
 */
import { existsSync } from 'node:fs';

import { checkoutRoot, filesOf, hasRun, listPullRequests, main, pageName, print, setOutput } from './shared.ts';

process.exitCode = await main(() => {
  const root = checkoutRoot();
  // A run that found nothing to do, or did not get as far as a plan, has no page either.
  const pages = hasRun(root)
    ? listPullRequests(root).filter((data) => data.status === 'ready' && data.action === 'open' && existsSync(filesOf(root, data.name).page))
    : [];
  setOutput('names', JSON.stringify(pages.map((data) => data.name)));
  setOutput('count', String(pages.length));
  print({ pages: pages.map((data) => ({ name: data.name, pullRequest: data.title, file: pageName(data.name) })) });
  return 0;
});
