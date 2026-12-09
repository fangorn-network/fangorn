import {
	concat,
	hexToNumber,
	hexToString,
	size,
	slice,
	stringToHex,
	toHex,
	type Hex,
	type WalletClient,
} from "viem";

/** Replaced at build time (tsdown `define`) by the FANGORN_BUILDER_CODE env var. */
declare const __FANGORN_BUILDER_CODE__: string | undefined;

/**
 * Fangorn's Base Builder Code. Base attributes onchain activity to an app by the
 * code in each transaction's calldata (ERC-8021), and grants and rewards follow that
 * attribution. It is public by design: every tagged transaction carries it.
 *
 * Baked into the build from the public FANGORN_BUILDER_CODE env var (tsdown.config.ts).
 * Empty — a build made with it set to "", or source run without the build — means
 * writes carry no Fangorn code.
 */
export const FANGORN_BUILDER_CODE: string =
	typeof __FANGORN_BUILDER_CODE__ === "string" ? __FANGORN_BUILDER_CODE__ : "";

/** The 16-byte ERC-8021 marker that ends every attribution suffix. */
const ERC8021_MARKER: Hex = "0x80218021802180218021802180218021";
const MARKER_SIZE = 16;

/**
 * An ERC-8021 schema-0 suffix: codes ∥ codesLength (1 byte) ∥ schemaId 0 ∥ marker.
 * Contracts ignore trailing calldata; offchain indexers read this back from the end.
 * Same bytes as ox's `Attribution.toDataSuffix({ codes })`.
 */
export function attributionSuffix(codes: readonly string[]): Hex {
	for (const code of codes)
		if (!/^[\x20-\x7e]+$/.test(code) || code.includes(","))
			throw new Error(
				`builder code ${JSON.stringify(code)} must be printable ASCII with no comma`,
			);
	const body = stringToHex(codes.join(","));
	const length = size(body);
	if (length > 255)
		throw new Error(
			`builder codes are ${String(length)} bytes; at most 255 fit`,
		);
	return concat([body, toHex(length, { size: 1 }), "0x00", ERC8021_MARKER]);
}

/**
 * The codes in a schema-0 ERC-8021 suffix at the end of `data`, or undefined when
 * `data` doesn't end in one (no marker, another schema, or a length that overruns).
 */
export function attributionCodes(data: Hex): string[] | undefined {
	const n = size(data);
	if (n < MARKER_SIZE + 2) return undefined;
	if (slice(data, n - MARKER_SIZE).toLowerCase() !== ERC8021_MARKER)
		return undefined;
	if (hexToNumber(slice(data, n - MARKER_SIZE - 1, n - MARKER_SIZE)) !== 0)
		return undefined;
	const length = hexToNumber(
		slice(data, n - MARKER_SIZE - 2, n - MARKER_SIZE - 1),
	);
	const start = n - MARKER_SIZE - 2 - length;
	if (start < 0) return undefined;
	if (length === 0) return [];
	return hexToString(slice(data, start, n - MARKER_SIZE - 2)).split(",");
}

/**
 * The suffix a Fangorn write carries: Fangorn's code, added to whatever suffix the
 * caller's wallet client already sets rather than replacing it (viem's per-call
 * `dataSuffix` overrides the client's, so an app's own code would otherwise be lost).
 *
 * - no Fangorn code in this build: the caller's suffix (if any), untouched.
 * - none set: Fangorn's code alone.
 * - exactly a schema-0 suffix: the caller's codes, then Fangorn's (once).
 * - anything else (schema 1/2, a non-ERC-8021 tag, or bytes ahead of the codes): left
 *   exactly as the caller set it. Appending after it would break its own reader,
 *   which also reads from the end.
 */
export function withFangornCode(
	existing?: Hex,
	code: string = FANGORN_BUILDER_CODE,
): Hex {
	if (code === "") return existing ?? "0x";
	if (existing === undefined || existing === "0x")
		return attributionSuffix([code]);
	const codes = attributionCodes(existing);
	if (codes === undefined) return existing;
	if (codes.includes(code)) return existing;
	// Bytes ahead of the codes are someone else's; re-encoding would drop them.
	if (attributionSuffix(codes) !== existing.toLowerCase()) return existing;
	return attributionSuffix([...codes, code]);
}

/** The suffix `walletClient` itself is configured to append, if any. */
export function clientSuffix(walletClient: WalletClient): Hex | undefined {
	const s = (walletClient as { dataSuffix?: Hex | { value: Hex } }).dataSuffix;
	return typeof s === "string" ? s : s?.value;
}

/** The suffix a write from `walletClient` should carry. */
export function writeSuffix(walletClient: WalletClient): Hex {
	return withFangornCode(clientSuffix(walletClient));
}
