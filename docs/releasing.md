# Versions and releases

[Back to the README](../README.md)

An ordinary push publishes nothing. A release is made when a version tag, such as `v0.1.1`, is pushed.

## Making a release

1. Test what you changed. To run everything on GitHub first, press *Run workflow* under *Actions* → *CI*.
2. On `main`, with everything committed: `bun run release`. [commit-and-tag-version](https://github.com/absolute-version/commit-and-tag-version)
   reads the commit messages since the last release, picks the version, writes the changelog, commits and tags. This stays on your computer.
3. `git push --follow-tags`. GitHub runs all tests on WASM and on PostgreSQL, makes the two downloads for Linux servers (one
   compiled ahead of time, one package for Bun), checks that both start with every engine, and publishes them. If a test fails, nothing is
   published. There is no download for macOS: build it from the project and install it with `bun run update:local`.

`bun run release --dry-run` shows what would happen. `bun run release --release-as 1.0.0` (or `minor`, `major`) picks the version yourself, and
`--prerelease beta` makes a test version.

## Which version

| Commit messages since the last release | Before 1.0 (now) | After 1.0 |
|---|---|---|
| `fix: uploads over 4 MB no longer stop halfway` | `0.1.0` → `0.1.1` | `1.0.0` → `1.0.1` |
| `feat: sign in with a passkey` | `0.1.0` → `0.1.1` | `1.0.0` → `1.1.0` |
| `feat!: functions are plain Bun code` (may break projects) | `0.1.0` → `0.2.0` | `1.0.0` → `2.0.0` |

Between two releases the number moves with each commit: a binary built from the project says `0.1.0+4.a9e1d57`, the 4th commit after
`0.1.0`. `bunbase --version` and the manager show it.

The biggest change decides. `docs:`, `test:`, `chore:` and the like stay out of the changelog.

Never delete or move a published tag: the single binary downloads pgvector from its own.
