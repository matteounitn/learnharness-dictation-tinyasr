"use strict";

/**
 * The settings record and the rows the host renders for it.
 *
 * Pure on purpose: the backend persists the record and the frontend publishes
 * the rows, so this module stays free of Node built-ins and can be bundled into
 * the renderer unchanged. The host presents settings rows but never stores
 * them, so the values live in a file the plugin owns in its data directory.
 */

/**
 * `decoding` is the beam width of the recogniser's full-context passes: the
 * model's default, or greedy, which is the fastest and least accurate.
 * `lowCpu` keeps the recogniser on one thread. `idleMinutes` is how long a
 * loaded model stays resident after the last dictation; zero keeps it for the
 * life of the process.
 */
const DEFAULT_SETTINGS = Object.freeze({ decoding: "balanced", lowCpu: true, idleMinutes: 5 });

const DECODING = Object.freeze({
	balanced: { label: "Balanced", beam: 0 },
	greedy: { label: "Fastest (greedy)", beam: 1 },
});

const IDLE_LIMIT_MINUTES = 120;

/** Coerces whatever is on disk into a usable, bounded record. */
function sanitizeSettings(input) {
	const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
	const idle = Number(source.idleMinutes);
	const decoding =
		typeof source.decoding === "string" && Object.hasOwn(DECODING, source.decoding)
			? source.decoding
			: DEFAULT_SETTINGS.decoding;
	return {
		decoding,
		lowCpu: typeof source.lowCpu === "boolean" ? source.lowCpu : DEFAULT_SETTINGS.lowCpu,
		idleMinutes: Number.isFinite(idle)
			? Math.min(IDLE_LIMIT_MINUTES, Math.max(0, Math.round(idle)))
			: DEFAULT_SETTINGS.idleMinutes,
	};
}

/** Applies a partial update on top of a known-good record. */
function mergeSettings(current, patch) {
	const update = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
	return sanitizeSettings({ ...current, ...update });
}

/** The engine arguments these settings select. */
const decoderOptions = settings => ({ beam: DECODING[settings.decoding].beam, lowCpu: settings.lowCpu });

/**
 * Settings rows in host form.
 *
 * `onChange` resolves once the backend has persisted the value, so the host
 * never renders a choice that was not saved. The row's header text is the
 * honest cost statement: a local model means a one-off download per language
 * family and a GPL-3.0-or-later runtime.
 */
function settingsRows(settings, apply) {
	const row = (key, label, type, value, extras = {}) => ({
		key,
		label,
		type,
		value,
		...extras,
		onChange: next => apply({ [key]: next }),
	});
	return [
		row("decoding", "Recognition speed", "dropdown", settings.decoding, {
			description: "Greedy decoding is the fastest pass over each sentence and the least accurate.",
			options: Object.entries(DECODING).map(([value, { label }]) => ({ value, label })),
		}),
		row("lowCpu", "Low CPU mode", "toggle", settings.lowCpu, {
			description: "Keeps the recogniser on one thread, for dictating while the app is busy.",
		}),
		row("idleMinutes", "Keep the model loaded (minutes)", "slider", settings.idleMinutes, {
			description:
				"A loaded model holds its memory until its process closes. Zero keeps it loaded for the session.",
			min: 0,
			max: IDLE_LIMIT_MINUTES,
			step: 1,
		}),
	];
}

module.exports = {
	DEFAULT_SETTINGS,
	sanitizeSettings,
	mergeSettings,
	decoderOptions,
	settingsRows,
};
