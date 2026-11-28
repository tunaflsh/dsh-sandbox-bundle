// Build the capability from source. The bundle ships the built capability
// under its own package, so the patch can insert the subpath directly; no
// separate package is installed or bundled.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const root = process.cwd();
const capabilityDir = path.join(root, "capability");
const tsdown = path.join(root, "node_modules/.bin/tsdown");

if (!existsSync(tsdown)) {
  console.error("prepare: node_modules/.bin/tsdown is missing; install devDependencies first");
  process.exit(1);
}

const result = spawnSync(tsdown, [], {
  cwd: capabilityDir,
  env: process.env,
  stdio: "inherit",
});
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);
