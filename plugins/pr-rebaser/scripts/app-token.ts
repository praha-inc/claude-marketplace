/**
 * Creates a token of the GitHub App that rebases the branches, pushes a resolution and
 * comments, for the steps that change something on GitHub. It is what `actions/rebase` and
 * `actions/push` use in place of an action of someone else, so that the key of the App is
 * read by this plugin alone.
 *
 * Usage: node app-token.ts
 *
 * The environment holds what it needs, so that nothing of it is part of a command:
 *
 * - `APP_ID`: the ID of the App, or its client ID.
 * - `APP_PRIVATE_KEY`: a private key of the App, as GitHub hands it out.
 * - `GITHUB_REPOSITORY`: the repository the App is installed on, as `owner/name`.
 *
 * The token is limited to that one repository and lasts an hour at most. The step gets the
 * outputs `token`, and `name` and `email`, the identity the commits of the App carry. The
 * token is masked in the log before it is handed on, and nothing else is printed of it.
 */
import { createSign } from 'node:crypto';

import { isRecord, main, setOutput } from './shared.ts';

const API = process.env['GITHUB_API_URL'] ?? 'https://api.github.com';

/** A token that says the request comes from the App itself, signed with its key. It lasts minutes. */
const appToken = (id: string, key: string): string => {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  // Issued a minute ago, for a clock that runs ahead of the one of GitHub.
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 540, iss: id })}`;
  try {
    return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key, 'base64url')}`;
  } catch {
    // Not the message of the error: nothing that could hold a part of the key is printed.
    throw new Error('APP_PRIVATE_KEY could not be used to sign: it is not a private key as GitHub hands it out for an App (a PEM file).');
  }
};

const request = async (method: string, route: string, token: string, body?: unknown): Promise<Record<string, unknown>> => {
  const response = await fetch(`${API}${route}`, {
    method,
    headers: {
      'accept': 'application/vnd.github+json',
      'authorization': `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      'user-agent': 'pr-rebaser',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const parsed: unknown = await response.json().catch(() => ({}));
  const answer = isRecord(parsed) ? parsed : {};
  if (!response.ok) {
    throw new Error(`${method} ${route} was answered with ${response.status}: ${typeof answer['message'] === 'string' ? answer['message'] : 'no message'}`);
  }
  return answer;
};

process.exitCode = await main(async () => {
  const id = (process.env['APP_ID'] ?? '').trim();
  const given = (process.env['APP_PRIVATE_KEY'] ?? '').trim();
  const repository = process.env['GITHUB_REPOSITORY'] ?? '';
  const [owner, name] = repository.split('/');
  if (id === '' || given === '') {
    throw new Error('The ID of the GitHub App and one of its private keys are needed: give the action `app-id` and `private-key`.');
  }
  if (owner === undefined || name === undefined || owner === '' || name === '') {
    throw new Error('GITHUB_REPOSITORY does not name a repository as owner/name.');
  }
  // A key that was stored on one line has its line breaks written out.
  const key = given.includes('\n') ? given : given.replaceAll(String.raw`\n`, '\n');

  let installation: Record<string, unknown>;
  try {
    installation = await request('GET', `/repos/${owner}/${name}/installation`, appToken(id, key));
  } catch (error) {
    throw new Error(`The GitHub App could not be found on ${repository}. Check its ID and its key, and that it is installed on the repository.`, { cause: error });
  }
  const slug = installation['app_slug'];
  if (typeof installation['id'] !== 'number' || typeof slug !== 'string') {
    throw new TypeError(`GitHub did not say how the App is installed on ${repository}.`);
  }
  const created = await request('POST', `/app/installations/${installation['id']}/access_tokens`, appToken(id, key), { repositories: [name] });
  const { token } = created;
  if (typeof token !== 'string' || token === '') {
    throw new Error('GitHub created no token for the App.');
  }
  // Before anything else is done with it: from here on the log shows it as stars.
  process.stdout.write(`::add-mask::${token}\n`);

  const bot = `${slug}[bot]`;
  const user = await request('GET', `/users/${encodeURIComponent(bot)}`, token);
  if (typeof user['id'] !== 'number') {
    throw new TypeError(`GitHub did not name the user ${bot} the App commits as.`);
  }
  setOutput('token', token);
  setOutput('name', bot);
  setOutput('email', `${user['id']}+${bot}@users.noreply.github.com`);
  process.stdout.write(`Created a token of the GitHub App ${slug} for ${repository}.\n`);
  return 0;
});
