"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { INT16_SCALE, decodeFrame, int16ToFloat32 } = require("../src/pcm.cjs");

function frame(...values) {
	const bytes = Buffer.alloc(values.length * 2);
	values.forEach((value, index) => bytes.writeInt16LE(value, index * 2));
	return bytes;
}

test("the int16 rails map onto the float range", () => {
	const samples = int16ToFloat32(frame(-32768, 32767, 0));
	assert.deepEqual([...samples], [-1, 32767 / INT16_SCALE, 0]);
	assert.equal(samples[0], -1);
	assert.ok(samples[1] < 1 && samples[1] > 0.999);
});

test("a full-scale negative sample is exactly minus one, not clamped", () => {
	// Dividing by 32767 would push -32768 past the rail; dividing by 32768 keeps
	// the whole int16 domain inside [-1, 1) without a branch.
	assert.equal(int16ToFloat32(frame(-32768))[0], -1);
	assert.equal(int16ToFloat32(frame(32767))[0] < 1, true);
});

test("the conversion is little-endian and keeps sample order", () => {
	const samples = int16ToFloat32(frame(1, -1, 256, -256));
	const step = 1 / INT16_SCALE;
	assert.deepEqual([...samples], [step, -step, 256 * step, -256 * step]);
});

test("a silent frame stays silent", () => {
	assert.deepEqual([...int16ToFloat32(frame(0, 0, 0, 0))], [0, 0, 0, 0]);
});

test("an odd byte count is refused instead of decoded into noise", () => {
	assert.throws(() => int16ToFloat32(Buffer.alloc(5)), /not int16 samples/);
});

test("an empty frame decodes to no samples", () => {
	assert.equal(int16ToFloat32(Buffer.alloc(0)).length, 0);
});

test("a base64 frame round-trips through the bridge", () => {
	const bytes = frame(-32768, 0, 32767);
	assert.deepEqual(decodeFrame(Buffer.from(bytes).toString("base64")), bytes);
});

test("an empty bridge payload is refused", () => {
	assert.throws(() => decodeFrame(""), /empty/);
	assert.throws(() => decodeFrame(null), /empty/);
});
