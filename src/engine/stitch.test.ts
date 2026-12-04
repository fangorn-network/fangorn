import { describe, it, expect, beforeEach } from "vitest";
import type { CID } from "multiformats/cid";
import type { Hex } from "viem";
import { FangornEngine, type RecordInput } from "./index.js";
import { MemLedger, MemRegistry } from "../test/mem-registry.js";
import { ZERO_HEAD } from "../contracts/index.js";
import { MemStorage, PUBLISHER, newRegistry, rootHex } from "./test-helpers.js";

//  stitches operate across repo heads
const rec = (id: string, v: string): RecordInput => ({
	id,
	type: "t",
	payload: { v },
});

describe("stitches", () => {
	let engine: FangornEngine;
	const push = async (base: CID | null, records: RecordInput[]) => {
		// create a commit and push to storage
		const { commitCid } = await engine.createCommit({
			repo: "src",
			base,
			records,
		});
		await engine.pushCommit(PUBLISHER, "src", commitCid);
		return commitCid;
	};

	beforeEach(() => {
		engine = new FangornEngine(new MemStorage(), newRegistry());
	});

	it("resolves to the record as it was at that position, after the repo moves on", async () => {
		// null = no root cid (is the first)
		// TODO: reorg params so null is optional (default to null)
		const c1 = await push(null, [rec("a", "1")]);
		const s = await engine.stitchTo(PUBLISHER, "src", "a");
		expect(s).toEqual({
			publisher: PUBLISHER,
			repo: "src",
			pos: 1,
			head: rootHex(c1),
			key: "a",
		});
		expect((await engine.checkStitch(s)).latest).toBe(true);

		await push(c1, [rec("a", "2")]);

		const checked = await engine.checkStitch(s);
		expect(checked.latest).toBe(false);
		expect(checked.record?.payload).toEqual({ v: "1" });
	});

	it("makes and checks a stitch at the current generation without reading the log", async () => {
		const registry = newRegistry();
		registry.log = () => Promise.reject(new Error("log read"));
		engine = new FangornEngine(new MemStorage(), registry);
		const c1 = await push(null, [rec("a", "1")]);
		const c2 = await push(c1, [rec("a", "2")]);
		const s = await engine.stitchTo(PUBLISHER, "src", "a");
		expect(s.pos).toBe(2);
		expect(s.head).toBe(rootHex(c2));
		const checked = await engine.checkStitch(s);
		expect(checked.latest).toBe(true);
		expect(checked.record?.payload).toEqual({ v: "2" });
	});

	it("rejects a stitch whose head the repo never had at that position", async () => {
		const c1 = await push(null, [rec("a", "1")]);
		const c2 = await push(c1, [rec("a", "2")]);
		const s = await engine.stitchTo(PUBLISHER, "src", "a");
		await expect(
			engine.checkStitch({ ...s, head: rootHex(c1) }),
		).rejects.toThrow(/false stitch/);
		await expect(engine.checkStitch({ ...s, pos: 3 })).rejects.toThrow(
			/no position 3/,
		);
		expect(s.head).toBe(rootHex(c2));
	});

	it("without a key, names the event: its diff", async () => {
		const c1 = await push(null, [rec("a", "1"), rec("b", "1")]);
		await push(c1, [rec("b", "2")]);
		const s = await engine.stitchTo(PUBLISHER, "src");
		const { diff } = await engine.checkStitch(s);
		expect([...(diff?.keys() ?? [])]).toEqual(["b"]);
	});

	it("a missing key at a true stitch is null, not an error", async () => {
		await push(null, [rec("a", "1")]);
		const s = await engine.stitchTo(PUBLISHER, "src", "nope");
		expect((await engine.checkStitch(s)).record).toBeNull();
	});
});

describe("a stitch across repos", () => {
	const OTHER: Hex = "0x00000000000000000000000000000000000000b2";
	let ledger: MemLedger;
	let storage: MemStorage;
	let mine: FangornEngine;
	let theirs: FangornEngine;
	const push = async (
		e: FangornEngine,
		p: Hex,
		repo: string,
		base: CID | null,
	) => {
		const { commitCid } = await e.createCommit({
			repo,
			base,
			records: [rec("a", repo + String(base))],
		});
		await e.pushCommit(p, repo, commitCid);
		return commitCid;
	};
	const reader = () =>
		new FangornEngine(storage, new MemRegistry(OTHER, ledger));

	beforeEach(() => {
		ledger = new MemLedger();
		storage = new MemStorage();
		mine = new FangornEngine(storage, new MemRegistry(PUBLISHER, ledger));
		theirs = new FangornEngine(storage, new MemRegistry(OTHER, ledger));
	});

	it("folds the log into each repo's latest head, and keeps old stitches readable", async () => {
		const a1 = await push(mine, PUBLISHER, "a", null);
		const b1 = await push(theirs, OTHER, "b", null);
		const s1 = await mine.restitch(null);
		expect((await mine.readStitch(s1)).n).toBe(2);
		expect((await reader().stitchedHead(s1, PUBLISHER, "a"))?.equals(a1)).toBe(
			true,
		);
		expect((await reader().stitchedHead(s1, OTHER, "b"))?.equals(b1)).toBe(
			true,
		);
		expect(await reader().stitchedHead(s1, PUBLISHER, "c")).toBeNull();

		const a2 = await push(mine, PUBLISHER, "a", a1);
		const s2 = await mine.restitch(s1);
		expect((await mine.readStitch(s2)).n).toBe(3);
		// a fresh reader with only the stitch's name resolves both, old and new
		expect((await reader().stitchedHead(s2, PUBLISHER, "a"))?.equals(a2)).toBe(
			true,
		);
		expect((await reader().stitchedHead(s2, OTHER, "b"))?.equals(b1)).toBe(
			true,
		);
		expect((await reader().stitchedHead(s1, PUBLISHER, "a"))?.equals(a1)).toBe(
			true,
		);
	});

	it("lists every head a stitch holds", async () => {
		const a1 = await push(mine, PUBLISHER, "a", null);
		const b1 = await push(theirs, OTHER, "b/c", null);
		const heads = await reader().stitchHeads(await mine.restitch(null));
		expect(
			heads.map((h) => [h.publisher, h.repo, h.head.toString()]).sort(),
		).toEqual(
			[
				[PUBLISHER.toLowerCase(), "a", a1.toString()],
				[OTHER.toLowerCase(), "b/c", b1.toString()],
			].sort(),
		);
	});

	it("an update gives the same root as a stitch built from scratch, uploading only new nodes", async () => {
		let prev: CID | null = null;
		const heads: CID[] = [];
		for (let i = 0; i < 40; i++)
			heads.push(await push(mine, PUBLISHER, `r${String(i)}`, null));
		prev = await mine.restitch(prev);
		await push(mine, PUBLISHER, "r7", heads[7]);
		const writes = storage.writes;
		const next = await mine.restitch(prev);
		expect(storage.writes - writes).toBe(2); // one CAR, one stitch block
		const scratch = await reader().restitch(null);
		expect(
			(await mine.readStitch(next)).root.equals(
				(await mine.readStitch(scratch)).root,
			),
		).toBe(true);
	});

	it("a filter keeps only matching repos", async () => {
		await push(mine, PUBLISHER, "a", null);
		await push(theirs, OTHER, "b", null);
		const only = (p: Hex, r: string) => r === "b";
		const s = await mine.restitch(null, only);
		expect(await reader().stitchedHead(s, PUBLISHER, "a")).toBeNull();
		expect(await reader().stitchedHead(s, OTHER, "b")).not.toBeNull();
		expect(await reader().verifyStitch(s, only)).toBe(true);
		expect(await reader().verifyStitch(s)).toBe(false);
	});

	it("verifies against the log root, after the log has moved on", async () => {
		const a1 = await push(mine, PUBLISHER, "a", null);
		const s1 = await mine.restitch(null);
		const { logRoot } = await mine.readStitch(s1);
		expect(logRoot).toMatch(/^0x[0-9a-f]{64}$/);
		await push(mine, PUBLISHER, "a", a1);
		expect(await reader().verifyStitch(s1)).toBe(true);
		const s2 = await mine.restitch(s1);
		expect(await reader().verifyStitch(s2)).toBe(true);
		// an RPC that lies about the log no longer matches the contract's root
		ledger.entries[0] = {
			...ledger.entries[0],
			timestamp: ledger.entries[0].timestamp + 1n,
		};
		expect(await reader().verifyStitch(s2)).toBe(false);
	});

	it("writes no stitch from a log that doesn't match the contract's log root", async () => {
		await push(mine, PUBLISHER, "a", null);
		await push(theirs, OTHER, "b", null);
		const s1 = await mine.restitch(null);
		await push(mine, PUBLISHER, "c", null);
		await push(mine, PUBLISHER, "d", null);
		const writes = storage.writes;
		// an RPC that leaves out the newest entry (a lagging node behind a load balancer)
		const log = ledger.entries;
		ledger.entries = log.slice(0, -1);
		await expect(mine.restitch(s1)).rejects.toThrow(/log root/);
		await expect(reader().restitch(null)).rejects.toThrow(/log root/);
		// one that leaves out the whole tail: no progress, so nothing is skipped either
		ledger.entries = log.slice(0, -2);
		expect((await mine.restitch(s1)).equals(s1)).toBe(true);
		expect(storage.writes).toBe(writes);
		// the next restitch from the last good stitch folds that range again
		ledger.entries = log;
		const s2 = await mine.restitch(s1);
		expect((await mine.readStitch(s2)).n).toBe(4);
		expect(await reader().verifyStitch(s2)).toBe(true);
	});

	it("folds in bounded steps to the same stitch as one fold", async () => {
		let a = await push(mine, PUBLISHER, "a", null);
		await push(theirs, OTHER, "b", null);
		a = await push(mine, PUBLISHER, "a", a);
		await push(mine, PUBLISHER, "c", null);
		await push(mine, PUBLISHER, "a", a);
		const only = (p: Hex, r: string) => r !== "c";
		let s = await mine.restitch(null, only, 0n, 2n);
		expect(await mine.readStitch(s)).toMatchObject({ n: 2, t: 2n });
		s = await mine.restitch(s, only, 0n, 4n);
		expect(await mine.readStitch(s)).toMatchObject({ n: 4, t: 4n });
		s = await mine.restitch(s, only, 0n, 99n); // past the head: up to the head
		expect(await mine.readStitch(s)).toMatchObject({ n: 5, t: 5n });
		const whole = await reader().restitch(null, only);
		expect(
			(await mine.readStitch(s)).root.equals(
				(await mine.readStitch(whole)).root,
			),
		).toBe(true);
		expect(await reader().verifyStitch(s, only)).toBe(true);
	});

	it("a bounded step with nothing in it still moves the stitch to its end", async () => {
		// blocks with no update in them: the clock moves, the log root doesn't
		const idle = (blocks: number) => {
			for (let i = 0; i < blocks; i++) {
				ledger.t++;
				ledger.logRoots.push(ledger.logRoots[ledger.logRoots.length - 1]);
			}
		};
		await push(mine, PUBLISHER, "a", null);
		const s0 = await mine.restitch(null);
		idle(5);
		await push(mine, PUBLISHER, "b", null); // at t 7
		const writes = storage.writes;
		const s1 = await mine.restitch(s0, undefined, 0n, 3n);
		expect(await mine.readStitch(s1)).toMatchObject({ n: 1, t: 3n });
		expect((await mine.readStitch(s1)).root).toEqual(
			(await mine.readStitch(s0)).root,
		);
		expect(storage.writes - writes).toBe(1); // the stitch block, no CAR
		const s2 = await mine.restitch(s1, undefined, 0n, 6n);
		expect(await mine.readStitch(s2)).toMatchObject({ n: 1, t: 6n });
		const s3 = await mine.restitch(s2, undefined, 0n, 9n);
		expect(await mine.readStitch(s3)).toMatchObject({ n: 2, t: 7n });
		expect(await reader().stitchedHead(s3, PUBLISHER, "b")).not.toBeNull();
		expect(await reader().verifyStitch(s3)).toBe(true);
		// caught up, with nothing new: the same stitch, as without a bound
		expect((await mine.restitch(s3, undefined, 0n, 99n)).equals(s3)).toBe(true);
	});

	it("with nothing new in the log, returns the same stitch", async () => {
		await push(mine, PUBLISHER, "a", null);
		const s = await mine.restitch(null);
		expect((await mine.restitch(s)).equals(s)).toBe(true);
	});

	describe("rescope: the same stitch over other repos, without reading the log", () => {
		const ab = (_: Hex, r: string) => r === "a" || r === "b";
		const bc = (_: Hex, r: string) => r === "b" || r === "c";
		/** An engine whose registry has no log to read (a pruned RPC) but can read heads. */
		const noLog = () => {
			const registry = new MemRegistry(OTHER, ledger);
			registry.log = () =>
				Promise.reject(new Error("pruned history unavailable"));
			registry.logRoot = () =>
				Promise.reject(new Error("pruned history unavailable"));
			return new FangornEngine(storage, registry);
		};

		it("drops repos the filter no longer takes and adds others at their heads: the root a fold under the new filter gives", async () => {
			const a1 = await push(mine, PUBLISHER, "a", null);
			const b1 = await push(theirs, OTHER, "b", null);
			const c1 = await push(mine, PUBLISHER, "c", null);
			const s1 = await mine.restitch(null, ab);

			const s2 = await noLog().rescope(s1, bc, [
				{ publisher: PUBLISHER, repo: "c", head: rootHex(c1) },
			]);
			expect(await reader().stitchedHead(s2, PUBLISHER, "a")).toBeNull();
			expect((await reader().stitchedHead(s2, OTHER, "b"))?.equals(b1)).toBe(
				true,
			);
			expect(
				(await reader().stitchedHead(s2, PUBLISHER, "c"))?.equals(c1),
			).toBe(true);
			// the same place in the log: the next restitch goes on from there
			const [was, now] = [await mine.readStitch(s1), await mine.readStitch(s2)];
			expect({ n: now.n, t: now.t, logRoot: now.logRoot }).toEqual({
				n: was.n,
				t: was.t,
				logRoot: was.logRoot,
			});
			const scratch = await reader().restitch(null, bc);
			expect(now.root.equals((await mine.readStitch(scratch)).root)).toBe(true);
			expect(await reader().verifyStitch(s2, bc)).toBe(true);

			// it goes on folding under the new filter
			const c2 = await push(mine, PUBLISHER, "c", c1);
			await push(mine, PUBLISHER, "a", a1);
			const s3 = await mine.restitch(s2, bc);
			expect(
				(await reader().stitchedHead(s3, PUBLISHER, "c"))?.equals(c2),
			).toBe(true);
			expect(await reader().stitchedHead(s3, PUBLISHER, "a")).toBeNull();
			expect(
				(await mine.readStitch(s3)).root.equals(
					(await mine.readStitch(await reader().restitch(null, bc))).root,
				),
			).toBe(true);
		});

		it("a repo never written adds nothing, and with nothing changed it's the same stitch", async () => {
			await push(mine, PUBLISHER, "a", null);
			const s1 = await mine.restitch(null);
			expect((await noLog().rescope(s1, () => true)).equals(s1)).toBe(true);
			expect(
				(
					await noLog().rescope(s1, () => true, [
						{ publisher: OTHER, repo: "new", head: ZERO_HEAD },
					])
				).equals(s1),
			).toBe(true);
		});
	});
});
