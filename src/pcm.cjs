"use strict";

/**
 * The frame boundary between the host's capture worklet and the engine.
 *
 * The worklet emits linear16 (int16 little-endian, mono, 16 kHz) as an
 * ArrayBuffer; tinyasr's streaming entry point reads float32 samples. The
 * conversion happens on the backend, so a frame crosses the plugin bridge as
 * 4 KiB of base64 instead of 8 KiB of expanded float payload.
 */

const INT16_SCALE = 32768;

/**
 * Int16 little-endian bytes to normalised float samples.
 *
 * Dividing by 32768 rather than 32767 keeps the mapping exact at the negative
 * rail: the worklet writes -32768 for full-scale negative, which becomes
 * exactly -1.0, while +32767 lands just under +1.0. No clamping is needed,
 * because every int16 already lies inside the range this scale produces.
 */
function int16ToFloat32(bytes) {
	if (bytes.byteLength % 2 !== 0) throw new Error("dictation frame is not int16 samples");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const samples = new Float32Array(bytes.byteLength / 2);
	for (let index = 0; index < samples.length; index += 1) {
		samples[index] = view.getInt16(index * 2, true) / INT16_SCALE;
	}
	return samples;
}

/** Decodes the base64 frame the frontend sends. */
function decodeFrame(text) {
	if (typeof text !== "string" || text === "") throw new Error("dictation frame is empty");
	return Buffer.from(text, "base64");
}

module.exports = { INT16_SCALE, int16ToFloat32, decodeFrame };
