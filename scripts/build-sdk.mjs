/**
 * Regenerates the portable type-only SDK from the LearnHarness checkout.
 *
 * The plugin is plain JavaScript, so the declarations exist for editor
 * completion and for reviewers reading the exact host contract beside the code.
 * The checkout is an authoring-time dependency only; nothing at runtime resolves
 * it and no published artifact refers to it.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const checkout = process.env.LEARNHARNESS_CHECKOUT ?? path.resolve(root, "..", "learnharness");
const generator = path.join(checkout, "scripts", "build-plugin-types.mjs");

const result = spawnSync(process.execPath, [generator, path.join(root, ".sdk")], { stdio: "inherit" });
if (result.error) throw result.error;
if (result.status !== 0) {
	throw new Error(
		`Could not generate the plugin API types from ${checkout}. ` +
			"Point LEARNHARNESS_CHECKOUT at a LearnHarness checkout that has scripts/build-plugin-types.mjs.",
	);
}
