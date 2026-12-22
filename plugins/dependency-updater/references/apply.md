# Applying the updates of a pull request directory

The `updates` of `pr.json` are what the pull request updates. Bring the worktree into exactly that state, and change nothing else.

Every update names where it goes: from `currentValue` to `newValue`, and when it is pinned, from `currentDigest` to `newDigest`.

- **Edit the declarations**, one by one, with the tool that edits files, not with `sed` or another command. Leave the rest of the line as it is: the prefix of a range, the quotes. When a file declares the current value more than once, change every one.
- **Digests.** For a pinned dependency (`uses: actions/checkout@<commit> # v6.0.1`, `FROM node:24-alpine@sha256:…`), replace the digest and the version next to it. A `pinDigest` update adds the digest: `actions/checkout@v6` becomes `actions/checkout@<newDigest> # v6`. A `newDigest` of another kind, such as the checksum of an npm package, has no place to be written by hand: it goes into the lock file.
- **Files under `.github/`:** change the version and the digest the update names, and nothing else on the line or in the file. When the edit itself is refused, try no other way: report that the update cannot be applied.
- **Update the lock file**, after every declaration is changed, with the package manager in the version the repository pins:

  | Package manager | Command |
  |-----------------|---------|
  | pnpm | `pnpm install --lockfile-only` |
  | npm | `npm install --package-lock-only --ignore-scripts` |
  | Yarn 2 or later | `yarn install --mode=update-lockfile` |
  | Bun | `bun install --lockfile-only` |
  | Cargo | `cargo update --package <crate> --precise <version>` |
  | Go | `go get <module>@<version>`, then `go mod tidy` |
  | Bundler | `bundle lock --update <gem>` |
  | Poetry | `poetry lock` |
  | uv | `uv lock` |
  | Composer | `composer update <package> --no-install --no-scripts` |
  | pub | `flutter pub get` in the directory of the `pubspec.yaml` when it depends on the Flutter SDK (`sdk: flutter`), `dart pub get` otherwise |

- **An update that only moves the locked version** (`newValue` equals `currentValue`, and it is not a digest) changes the lock file alone. The commands above keep a locked version that is still in range, so name the dependency and the version: `pnpm update --no-save --lockfile-only <name>@<newVersion>`.

When everything is applied, `node <plugin>/scripts/check.ts <name>` checks that nothing but the versions and the lock files changed, and makes the update commit. Commit nothing yourself.
