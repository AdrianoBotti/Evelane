// The Evelane version. The git tag is the only source of truth: a release
// build sets it with `--define EVELANE_VERSION='"1.2.3"'` (release.yml, from
// the tag), and every other build (local bundle, dev server, tests) is "dev",
// so nothing mistakes a self-built binary for a release.
declare const EVELANE_VERSION: string | undefined;

export const VERSION: string =
  typeof EVELANE_VERSION === "string" && EVELANE_VERSION.trim() !== "" ? EVELANE_VERSION.trim() : "dev";
