/**
 * Tells whether a changed line changes nothing but the version of a dependency.
 *
 * publish.ts decides with it what a session may do without a person looking: which pull
 * requests merge on their own, and which changes to files under `.github/` are pushed at
 * all. The session cannot be asked, because it may come from a job that ran code of the
 * dependencies it updates. So the decision is made from the lines themselves.
 *
 * The rule is the same for every kind of file, and errs on the side of "no": two lines
 * must be the same once their versions are taken out, and what differs must be a version.
 */

/**
 * A version as it is written where a dependency is declared: `1.2.3`, `v4`, `20-alpine`,
 * or a digest. It does not start inside a name: the `6` of `es6-promise` is not one.
 */
const VERSION = /(?<![A-Za-z0-9._+])(?:v?\d[A-Za-z0-9._+-]*|[0-9a-f]{7,128})(?![A-Za-z0-9])/g;

/**
 * What pinning adds to a line and takes away again, which is not a change of what is used:
 * the digest behind a Docker image, and the comment that names the version of a digest.
 */
const PINNED_DIGEST = /@sha256:[0-9a-f]{64}/g;
const VERSION_COMMENT = /\s+#\s*(?:tag=)?v?\d[A-Za-z0-9._+-]*\s*$/;

/**
 * What follows a version that is in truth part of a name: the owner of an action or the
 * host of an image, before a slash, and the name of a package that ends in a number,
 * before the colon or the equals sign of its own version. A change there is not one of a
 * version, however much the name looks like one.
 */
const NAMES_SOMETHING = /^(?:\/|["']?\s*[:=])/;

/** What precedes a version that is in truth the host of an address. */
const STARTS_ADDRESS = /\/\/$/;

const unpinned = (line: string): string => {
  return line.replaceAll(PINNED_DIGEST, '').replace(VERSION_COMMENT, '');
};

/** Whether `added` is `removed` with nothing but versions changed. */
export const isVersionChange = (removed: string, added: string): boolean => {
  const before = unpinned(removed);
  const after = unpinned(added);
  if (before.replaceAll(VERSION, '\0') !== after.replaceAll(VERSION, '\0')) {
    return false;
  }
  const old = [...before.matchAll(VERSION)];
  return [...after.matchAll(VERSION)].every((match, index) => {
    return match[0] === old[index]?.[0]
      || (!NAMES_SOMETHING.test(after.slice(match.index + match[0].length)) && !STARTS_ADDRESS.test(after.slice(0, match.index)));
  });
};

/**
 * Whether a patch of one file, made without lines of context, changes nothing but versions:
 * the file is neither created nor deleted, its mode stays, and each line that is removed
 * is replaced by one that differs in its versions only.
 */
export const changesVersionsOnly = (patch: string): boolean => {
  const removed: string[] = [];
  const added: string[] = [];
  const paired = (): boolean => {
    const result = removed.length === added.length && removed.every((line, index) => isVersionChange(line, added[index] ?? ''));
    removed.length = 0;
    added.length = 0;
    return result;
  };

  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      if (!paired()) {
        return false;
      }
      inHunk = true;
    } else if (!inHunk) {
      if (/^(?:old mode|new mode|new file mode|deleted file mode|rename |copy |Binary files|GIT binary patch)/.test(line)) {
        return false;
      }
    } else if (line.startsWith('-')) {
      removed.push(line.slice(1));
    } else if (line.startsWith('+')) {
      added.push(line.slice(1));
    }
  }
  return inHunk && paired();
};
