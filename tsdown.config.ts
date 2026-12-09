import { defineConfig } from "tsdown";

// Fangorn's Base Builder Code (public: it rides in every tagged tx's calldata), baked
// into lib/ so every write the SDK sends is attributed to Fangorn on Base (ERC-8021).
// Unset is an error so a release can't silently ship without it; set it to "" to
// build without attribution on purpose.
const builderCode = process.env.FANGORN_BUILDER_CODE;
if (builderCode === undefined)
	throw new Error(
		'FANGORN_BUILDER_CODE is not set. Set it to Fangorn\'s Base Builder Code (see env.example), or to "" to build without attribution.',
	);
if (
	builderCode !== "" &&
	(!/^[\x20-\x7e]+$/.test(builderCode) || builderCode.includes(","))
)
	throw new Error(
		`FANGORN_BUILDER_CODE ${JSON.stringify(builderCode)} must be printable ASCII with no comma`,
	);

export default defineConfig({
	define: { __FANGORN_BUILDER_CODE__: JSON.stringify(builderCode) },
	dts: true,
	entry: ["src/**/*.ts", "!src/**/*.test.*"],
	fixedExtension: false,
	outDir: "lib",
	unbundle: true,
});
