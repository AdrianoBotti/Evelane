// Signs release binaries for the self-update (src/update.ts): for each file
// it writes <file>.sha256 (`sha256sum` format) and <file>.sig, the base64
// Ed25519 signature of the manifest naming the release tag, the file's name
// (the asset) and its SHA-256 (signedManifest in src/update.ts; the updater
// rebuilds it, so it isn't published). Each signature is checked against the
// public key, so a secret and a variable that don't belong together stop the
// release instead of shipping updates nobody can install.
//
//   EVELANE_SIGNING_KEY=<private key PEM> EVELANE_UPDATE_KEY=<public key> \
//     bun scripts/sign-release.ts --tag v1.2.3 release/evelane release/evelane.exe
//
// It needs no `bun install`: src/update.ts imports only node: modules.
//
// Used by .github/workflows/release.yml; scripts/update-keygen.ts makes the keys.
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { sha256Hex, signedManifest, verifySignature } from "../src/update";

const pem = process.env.EVELANE_SIGNING_KEY?.trim();
const publicKey = process.env.EVELANE_UPDATE_KEY?.trim();
if (!pem || !publicKey) {
  console.error(
    "sign-release: EVELANE_SIGNING_KEY (secret) and EVELANE_UPDATE_KEY (variable) must both be set; see scripts/update-keygen.ts",
  );
  process.exit(1);
}
const args = process.argv.slice(2);
const tagAt = args.indexOf("--tag");
const tag = tagAt >= 0 ? args[tagAt + 1]?.trim() : undefined;
const files = tagAt >= 0 ? args.filter((_, i) => i !== tagAt && i !== tagAt + 1) : args;
if (!tag || files.length === 0) {
  console.error("usage: bun scripts/sign-release.ts --tag <release tag> <file>...");
  process.exit(2);
}
const key = createPrivateKey(pem);
for (const file of files) {
  const data = readFileSync(file);
  const hash = sha256Hex(data);
  const manifest = signedManifest(tag, basename(file), hash);
  const sig = sign(null, Buffer.from(manifest, "utf8"), key).toString("base64");
  if (!verifySignature(manifest, sig, publicKey)) {
    console.error(`sign-release: the signature of ${file} doesn't verify with EVELANE_UPDATE_KEY: the secret and the variable are not one key pair`);
    process.exit(1);
  }
  writeFileSync(`${file}.sha256`, `${hash}  ${basename(file)}\n`);
  writeFileSync(`${file}.sig`, `${sig}\n`);
  console.log(`signed ${file}`);
}
