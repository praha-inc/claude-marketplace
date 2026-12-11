/**
 * Records that it is decided which updates a pull request directory holds and why, and that
 * its `plan.md` says so: the directory is `planned` from then on. A run that is resumed
 * goes on from there, and the fixer of an individual pull request starts from that file.
 *
 * Usage: node planned.ts <name>...
 *
 * A group is only planned once its updates are applied and checked, which its runner does.
 */
import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { checkoutRoot, filesOf, main, print, readPullRequest, writePullRequest } from './shared.ts';

process.exitCode = await main(() => {
  const { positionals } = parseArgs({ allowPositionals: true });
  if (positionals.length === 0) {
    throw new Error('Usage: node planned.ts <name>...');
  }
  const root = checkoutRoot();
  const planned: string[] = [];
  for (const name of positionals) {
    const data = readPullRequest(root, name);
    const { plan } = filesOf(root, name);
    if (data.action !== 'open') {
      throw new Error(`The pull request directory "${name}" is one to ${data.action}, which is not planned.`);
    }
    if (data.status !== 'pending' && data.status !== 'planned') {
      throw new Error(`The pull request directory "${name}" is already ${data.status}.`);
    }
    if (!existsSync(plan) || readFileSync(plan, 'utf8').trim() === '') {
      throw new Error(`${plan} is not written. Write there which dependencies the pull request updates, from and to which versions, what was run and how it went${data.kind === 'individual' ? ', and why it is a pull request of its own: the evidence, the places in the repository, and what has to change' : ''}.`);
    }
    if (data.kind === 'group' && data.commits.update === null) {
      throw new Error(`The updates of the group "${name}" are not applied and checked yet. Its runner does that, with check.ts.`);
    }
    data.status = 'planned';
    writePullRequest(root, data);
    planned.push(name);
  }
  print({ planned });
  return 0;
});
