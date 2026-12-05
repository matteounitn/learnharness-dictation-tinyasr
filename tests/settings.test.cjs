"use strict";

/**
 * Settings: the record the backend persists and the rows the host renders.
 *
 * The host presents rows but never stores them, so the plugin owns both the
 * validation and the file. These tests pin the bounds (a slider value out of
 * range must not reach the decoder), the round trip, and the row shape the host
 * validates against `PluginSettingsSchema`.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DEFAULT_SETTINGS, mergeSettings, decoderOptions, settingsRows } = require("../src/settings.cjs");
const { readSettings, writeSettings } = require("../src/settings-store.cjs");

function inDirectory(run) {
	const directory = mkdtempSync(join(tmpdir(), "tinyasr-settings-"));
	try {
		return run(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

test("a missing or unreadable record falls back to the defaults", () => {
	inDirectory(directory => {
		assert.deepEqual(readSettings(directory), DEFAULT_SETTINGS);
		writeFileSync(join(directory, "settings.json"), "{ not json");
		assert.deepEqual(readSettings(directory), DEFAULT_SETTINGS);
		writeFileSync(join(directory, "settings.json"), JSON.stringify({ decoding: "nonsense", idleMinutes: -4 }));
		assert.deepEqual(readSettings(directory), { ...DEFAULT_SETTINGS, idleMinutes: 0 });
	});
});

test("a written record reads back unchanged and leaves no temporary file", () => {
	inDirectory(directory => {
		const settings = { decoding: "greedy", lowCpu: false, idleMinutes: 30 };
		writeSettings(directory, settings);
		assert.deepEqual(readSettings(directory), settings);
		assert.throws(() => readFileSync(join(directory, "settings.json.tmp")), /ENOENT/);
	});
});

test("a partial update is merged and bounded", () => {
	const merged = mergeSettings(DEFAULT_SETTINGS, { idleMinutes: 5_000 });
	assert.equal(merged.idleMinutes, 120, "the idle slider must not exceed its own maximum");
	assert.equal(merged.decoding, DEFAULT_SETTINGS.decoding, "an untouched field keeps its value");
	assert.equal(mergeSettings(DEFAULT_SETTINGS, { decoding: "greedy" }).decoding, "greedy");
	assert.equal(mergeSettings(DEFAULT_SETTINGS, { idleMinutes: -1 }).idleMinutes, 0);
	assert.equal(mergeSettings(DEFAULT_SETTINGS, { lowCpu: "yes" }).lowCpu, DEFAULT_SETTINGS.lowCpu);
});

test("the settings select the decoder arguments", () => {
	assert.deepEqual(decoderOptions({ decoding: "balanced", lowCpu: true }), { beam: 0, lowCpu: true });
	assert.deepEqual(decoderOptions({ decoding: "greedy", lowCpu: false }), { beam: 1, lowCpu: false });
});

test("the rows match the schema the host validates", () => {
	const applied = [];
	const rows = settingsRows(DEFAULT_SETTINGS, patch => {
		applied.push(patch);
		return Promise.resolve();
	});
	assert.deepEqual(
		rows.map(row => [row.key, row.type]),
		[
			["decoding", "dropdown"],
			["lowCpu", "toggle"],
			["idleMinutes", "slider"],
		],
	);
	for (const row of rows) {
		assert.equal(typeof row.label, "string");
		assert.ok(row.label.length > 0);
		assert.equal(typeof row.description, "string");
		assert.equal(typeof row.onChange, "function");
	}
	const decoding = rows.find(row => row.key === "decoding");
	assert.deepEqual(
		decoding.options.map(option => option.value),
		["balanced", "greedy"],
	);
	assert.equal(typeof decoding.value, "string");
	const slider = rows.find(row => row.key === "idleMinutes");
	assert.equal(slider.value, DEFAULT_SETTINGS.idleMinutes);
	assert.equal(slider.min, 0);
	assert.equal(slider.max, 120);
	assert.equal(slider.step, 1);
});

test("a row reports the single setting it changed", async () => {
	const applied = [];
	const rows = settingsRows(DEFAULT_SETTINGS, patch => {
		applied.push(patch);
		return Promise.resolve();
	});
	await rows.find(row => row.key === "lowCpu").onChange(false);
	await rows.find(row => row.key === "idleMinutes").onChange(45);
	assert.deepEqual(applied, [{ lowCpu: false }, { idleMinutes: 45 }]);
});

test("the rows explain the cost of a local model in their header text", () => {
	const described = settingsRows(DEFAULT_SETTINGS, () => Promise.resolve())
		.map(row => row.description)
		.join(" ");
	assert.match(described, /unlike|hold|memory|thread|accurate/i);
});
