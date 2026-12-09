import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { concat, type Hex, type WalletClient } from "viem";
import {
	FANGORN_BUILDER_CODE,
	attributionCodes,
	attributionSuffix,
	withFangornCode,
	writeSuffix,
} from "./attribution.js";

// Reference vectors from ox 0.14.65 `Attribution.toDataSuffix({ codes })`, the
// encoder Base's docs use.
const OURS: Hex =
	"0x62635f32707932756371660b0080218021802180218021802180218021";
const APP_THEN_OURS: Hex =
	"0x6170705f782c62635f3270793275637166110080218021802180218021802180218021";

describe("ERC-8021 attribution", () => {
	it("encodes Fangorn's Builder Code byte-for-byte as ox does", () => {
		expect(FANGORN_BUILDER_CODE).toBe("bc_2py2ucqf");
		expect(attributionSuffix([FANGORN_BUILDER_CODE])).toBe(OURS);
		expect(attributionSuffix(["app_x", FANGORN_BUILDER_CODE])).toBe(
			APP_THEN_OURS,
		);
		expect(OURS.endsWith("80218021802180218021802180218021")).toBe(true);
	});

	it("reads back the codes it writes, after any calldata", () => {
		const code = fc
			.string({ minLength: 1, maxLength: 12 })
			.filter((s) => /^[\x20-\x7e]+$/.test(s) && !s.includes(","));
		fc.assert(
			fc.property(
				fc.array(code, { minLength: 1, maxLength: 8 }),
				fc.uint8Array({ maxLength: 64 }),
				(codes, calldata) => {
					const data = concat([
						`0x${Buffer.from(calldata).toString("hex")}`,
						attributionSuffix(codes),
					]);
					expect(attributionCodes(data)).toEqual(codes);
				},
			),
		);
	});

	it("finds no codes in calldata without the marker, or another schema", () => {
		expect(attributionCodes("0x")).toBeUndefined();
		expect(attributionCodes(`0x${"ab".repeat(40)}`)).toBeUndefined();
		// Schema 1 (custom registry): not ours to parse.
		const schema1: Hex = `0x${OURS.slice(2, -34)}01${OURS.slice(-32)}`;
		expect(attributionCodes(schema1)).toBeUndefined();
		// A length that runs past the start.
		expect(attributionCodes(`0xff00${OURS.slice(-32)}`)).toBeUndefined();
	});

	it("refuses codes that can't round-trip", () => {
		expect(() => attributionSuffix(["a,b"])).toThrow(/comma/);
		expect(() => attributionSuffix(["é"])).toThrow(/ASCII/);
		expect(() => attributionSuffix(["x".repeat(256)])).toThrow(/255/);
	});

	it("adds Fangorn's code to a caller's own suffix instead of replacing it", () => {
		expect(withFangornCode()).toBe(OURS);
		expect(withFangornCode("0x")).toBe(OURS);
		// An app's own code stays, first.
		expect(withFangornCode(attributionSuffix(["app_x"]))).toBe(APP_THEN_OURS);
		// Already there: unchanged, never twice.
		expect(withFangornCode(APP_THEN_OURS)).toBe(APP_THEN_OURS);
		expect(withFangornCode(OURS)).toBe(OURS);
		// Not schema 0, or not ERC-8021 at all: left exactly as set.
		expect(withFangornCode("0xdeadbeef")).toBe("0xdeadbeef");
		// Someone else's bytes ahead of the codes: left as set, not dropped.
		const prefixed = concat(["0xdeadbeef", attributionSuffix(["app_x"])]);
		expect(withFangornCode(prefixed)).toBe(prefixed);
	});

	it("a build with no Fangorn code leaves the caller's suffix untouched", () => {
		expect(withFangornCode(undefined, "")).toBe("0x");
		expect(withFangornCode("0x", "")).toBe("0x");
		const app = attributionSuffix(["app_x"]);
		expect(withFangornCode(app, "")).toBe(app);
	});

	it("reads the wallet client's suffix in either viem form", () => {
		const app = attributionSuffix(["app_x"]);
		const client = (dataSuffix?: unknown) =>
			({ dataSuffix }) as unknown as WalletClient;
		expect(writeSuffix(client())).toBe(OURS);
		expect(writeSuffix(client(app))).toBe(APP_THEN_OURS);
		expect(writeSuffix(client({ value: app, required: true }))).toBe(
			APP_THEN_OURS,
		);
	});
});
