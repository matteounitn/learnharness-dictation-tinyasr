/**
 * Syntax check over every JavaScript file in the project.
 *
 * `node --check` parses a file the way Node will load it, which catches a broken
 * source file before the bundler turns it into an unreviewable artifact. The
 * package is `"type": "module"`, so the `.js` sources are parsed as ESM and the
 * `.cjs` ones as CommonJS, each without extra flags.
 */
import { execFileSync } from "node:child_process";
import { globSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const files = globSync(["src/**/*.{js,cjs}", "scripts/**/*.mjs", "tests/**/*.cjs"], { cwd: root }).sort();

for (const file of files) execFileSync(process.execPath, ["--check", file], { cwd: root, stdio: "inherit" });
console.log(`Checked ${files.length} JavaScript files.`);
