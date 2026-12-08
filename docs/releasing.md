# Releasing Evelane

For maintainers: how binaries are built, versioned, signed and published. Users install and update from the README.

## Building locally

The binary embeds the frontend, so it's a single file:

```sh
bun run bundle      # -> ./evelane        (Linux x64)
bun run bundle:win  # -> ./evelane.exe    (Windows x64)
```

A local build reports its version as `dev` and never updates itself. `--windows-icon` only works when compiling on Windows, so a local cross-compile from Linux produces an `.exe` without an icon. The release workflow builds the Windows binary on a `windows-latest` runner, which gives the `.exe` its icon.

## Making a release

Releases are built by GitHub Actions ([`.github/workflows/release.yml`](../.github/workflows/release.yml)) when a `v*` tag is pushed:

```sh
git tag v0.3.0
git push origin v0.3.0
```

1. The workflow first runs the same checks as every push (`ci.yml`: typecheck, API and e2e tests on Linux, tests on Windows). If they fail, nothing is built.
2. It builds the Linux and Windows binaries, with the version and the public update key built in.
3. It signs both binaries and publishes the release, with notes generated from the commits.

The version comes from the tag (`v0.3.0` → `0.3.0`); the `version` in `package.json` is not used. `evelane --version` prints it, `GET /api/version` serves it, the log records it at start, and the UI shows it in the sidebar and at the bottom of History.

Each release publishes:

| File | Purpose |
| --- | --- |
| `evelane`, `evelane.exe` | The programs |
| `SHA256SUMS` | Checksums for a manual download: `sha256sum --check --ignore-missing SHA256SUMS` |
| `evelane.sha256`, `evelane.sig`, `evelane.exe.sha256`, `evelane.exe.sig` | What the self-update checks before installing |

## Signing releases

The self-update (`src/update.ts`) only installs binaries signed with the project's Ed25519 key. To set the key up once:

1. Run `bun scripts/update-keygen.ts` in your own terminal. It prints a public key and a private key and writes nothing to disk.
2. On GitHub, go to *Settings → Secrets and variables → Actions*. Add the private key (the whole PEM block, BEGIN and END lines included) as the **secret** `EVELANE_SIGNING_KEY`, and the public key (one base64 line) as the **variable** `EVELANE_UPDATE_KEY`.
3. Keep a backup of the private key somewhere safe, such as a password manager, and never commit it.

`gh secret list` and `gh variable list` should then each show one entry.

If the private key is lost, releases must be signed with a new key pair. Every installed copy then needs one manual download of a build that carries the new public key, because the copies already installed only accept the old key.

### How signing works

The release workflow builds the public key into each binary (`--define EVELANE_UPDATE_KEY`) and runs `scripts/sign-release.ts --tag <tag>`. For each binary, the script signs four lines: the text `evelane-update-v1`, the tag, the file name and the file's SHA-256. This text isn't published; the updater rebuilds it from what it downloaded. So a signature can't be reused for another release, another file or another system's build.

The script checks each signature against the public key before anything is published. If the secret and the variable don't belong together, or either is missing, the release fails instead of publishing updates nobody can install. The signing job runs no `bun install`: the script and `src/update.ts` use only `node:` modules (a test checks it), so no dependency runs next to the private key.

The updater looks for releases only in `AdrianoBotti/Evelane` (`RELEASE_REPO` in `src/update.ts`). The repository must be public for the update check to work, because the check asks GitHub's API without a token.
