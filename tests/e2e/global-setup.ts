// The client build every worker's server serves from ./public.
import { execSync } from "node:child_process";

export default function globalSetup() {
  execSync("bun run build:client", { stdio: "inherit" });
}
