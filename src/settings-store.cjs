"use strict";

/**
 * The settings record on disk.
 *
 * The host renders settings rows but never stores them, so this plugin owns the
 * file. Writes go through a temporary file: an interrupted write must leave the
 * previous record readable, because a truncated `settings.json` would silently
 * reset every choice on the next start.
 */

const { mkdirSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { DEFAULT_SETTINGS, sanitizeSettings } = require("./settings.cjs");

const SETTINGS_FILE = "settings.json";

function readSettings(dataDirectory) {
	try {
		return sanitizeSettings(JSON.parse(readFileSync(join(dataDirectory, SETTINGS_FILE), "utf8")));
	} catch {
		return { ...DEFAULT_SETTINGS };
	}
}

function writeSettings(dataDirectory, settings) {
	mkdirSync(dataDirectory, { recursive: true });
	const target = join(dataDirectory, SETTINGS_FILE);
	writeFileSync(`${target}.tmp`, `${JSON.stringify(settings, null, "\t")}\n`);
	renameSync(`${target}.tmp`, target);
}

module.exports = { SETTINGS_FILE, readSettings, writeSettings };
