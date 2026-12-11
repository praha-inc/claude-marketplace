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
const PINNED_DIGEST = /@sha256:([0-9a-f]{64})/g;
const VERSION_COMMENT = /\s+#\s*(?:tag=)?(v?\d[A-Za-z0-9._+-]*)\s*$/;

/** A version that is the id of a commit or the digest of an image. */
const DIGEST = /^[0-9a-f]{40,128}$/;

/**
 * What follows a version that is in truth part of a name: the owner of an action or the
 * host of an image, before a slash, and the name of a package that ends in a number,
 * before the colon or the equals sign of its own version. A change there is not one of a
 * version, however much the name looks like one.
 */
const NAMES_SOMETHING = /^(?:\/|["']?\s*[:=])/;

/** What precedes a version that is in truth the host of an address. */
const STARTS_ADDRESS = /\/\/$/;

/** A line without what pinning adds. The comment first: a digest that stands in one is not behind an image. */
const unpinned = (line: string): string => {
  return line.replace(VERSION_COMMENT, '').replaceAll(PINNED_DIGEST, '');
};

/** The digests behind the images of a line, each by where it stands in the line without them. */
const pinsOf = (line: string): Map<number, string> => {
  const pins = new Map<number, string>();
  let taken = 0;
  for (const match of line.replace(VERSION_COMMENT, '').matchAll(PINNED_DIGEST)) {
    pins.set(match.index - taken, match[1] ?? '');
    taken += match[0].length;
  }
  return pins;
};

/** The versions a text holds, such as the `1.2.3` of the range `^1.2.3`. */
export const versionsIn = (text: string): string[] => {
  return [...text.matchAll(VERSION)].map((match) => match[0]);
};

/**
 * The changes of versions that are expected of a file, which is what its updates say. A
 * line that only changes a version can still change what runs: an address, a host or a
 * condition can be written with a number in it. Where it matters, each version that changes
 * therefore has to be one an update moves, to one that update moves it to.
 */
export type Expected = {
  /** A version an update moves away from, and one it moves to. */
  from: Set<string>;
  to: Set<string>;
  /**
   * For an update that pins a name that is no version, such as a branch an action is used
   * at: the name, and the commit it is pinned to.
   */
  pin?: { name: string; digest: string };
}[];

/** A line that names an action or a reusable workflow, and nothing after it. */
const USES = /^\s*(?:-\s*)?uses:\s*[\w./@-]+$/;

/**
 * Whether `added` is `removed` with the name of a branch pinned to a commit the way an
 * update says: `uses: owner/action@main` becomes `uses: owner/action@<commit> # main`, and
 * nothing else changes. A branch is no version, so the rule for versions below does not
 * know it.
 */
const pinsName = (removed: string, added: string, expected: Expected): boolean => {
  const line = removed.trimEnd();
  return USES.test(line) && expected.some(({ pin }) => {
    return pin !== undefined && line.endsWith(`@${pin.name}`) && added === `${line.slice(0, -pin.name.length)}${pin.digest} # ${pin.name}`;
  });
};

const moves = (expected: Expected, from: string, to: string): boolean => {
  // A commit or a digest is not given up for a name that can be moved, such as a tag.
  return (!DIGEST.test(from) || DIGEST.test(to)) && expected.some((update) => update.from.has(from) && update.to.has(to));
};

const reaches = (expected: Expected, to: string): boolean => {
  const plain = to.replace(/^v(?=\d)/, '');
  return expected.some((update) => [...update.to].some((version) => version.replace(/^v(?=\d)/, '') === plain));
};

/**
 * Whether what pinning adds to a line is expected: the digest behind an image, and the
 * version a comment names, are the same as before or what an update leads to. A line may
 * not lose a digest it had, and may not move it to where it pins nothing.
 */
const pinsAsExpected = (removed: string, added: string, expected: Expected): boolean => {
  const before = pinsOf(removed);
  const after = pinsOf(added);
  const comment = VERSION_COMMENT.exec(added)?.[1];
  return [...before.keys()].every((place) => after.has(place))
    && [...after].every(([place, digest]) => digest === before.get(place) || reaches(expected, digest))
    && (comment === undefined || comment === VERSION_COMMENT.exec(removed)?.[1] || reaches(expected, comment));
};

/**
 * Whether `added` is `removed` with nothing but versions changed. With `expected`, each
 * version that changes also has to be one of those.
 */
export const isVersionChange = (removed: string, added: string, expected?: Expected): boolean => {
  if (expected !== undefined && pinsName(removed, added, expected)) {
    return true;
  }
  const before = unpinned(removed);
  const after = unpinned(added);
  if (before.replaceAll(VERSION, '\0') !== after.replaceAll(VERSION, '\0')) {
    return false;
  }
  if (expected !== undefined && !pinsAsExpected(removed, added, expected)) {
    return false;
  }
  const old = [...before.matchAll(VERSION)];
  return [...after.matchAll(VERSION)].every((match, index) => {
    const previous = old[index]?.[0] ?? '';
    return match[0] === previous
      || (!NAMES_SOMETHING.test(after.slice(match.index + match[0].length))
        && !STARTS_ADDRESS.test(after.slice(0, match.index))
        && (expected === undefined || moves(expected, previous, match[0])));
  });
};

/**
 * Whether a patch of one file, made without lines of context, changes nothing but versions:
 * the file is neither created nor deleted, its mode stays, and each line that is removed
 * is replaced by one that differs in its versions only. With `expected`, those versions
 * also have to be ones the updates of the file move.
 */
export const changesVersionsOnly = (patch: string, expected?: Expected): boolean => {
  const removed: string[] = [];
  const added: string[] = [];
  const paired = (): boolean => {
    const result = removed.length === added.length && removed.every((line, index) => isVersionChange(line, added[index] ?? '', expected));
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
