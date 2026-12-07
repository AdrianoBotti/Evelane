// Makes the Ed25519 key pair that signs releases for the self-update
// (src/update.ts). Run it once, by hand: `bun scripts/update-keygen.ts`.
// It prints both keys and writes nothing: the private key never touches the
// repo or the disk unless you put it there.
//
// Then, on GitHub (Settings → Secrets and variables → Actions):
//   - secret   EVELANE_SIGNING_KEY = the private key (the whole PEM block)
//   - variable EVELANE_UPDATE_KEY  = the public key (one base64 line)
// and keep a backup of the private key somewhere safe (a password manager).
// Losing it means one manual download for everyone: builds with a new key
// can't be checked by binaries that carry the old one.
import { generateKeyPairSync } from "node:crypto";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString().trim();

console.log(`Public key: set it as the repository VARIABLE EVELANE_UPDATE_KEY

${raw.toString("base64")}

Private key: set it as the repository SECRET EVELANE_SIGNING_KEY, and keep a
backup somewhere safe (a password manager). Never commit it.

${pem}
`);
