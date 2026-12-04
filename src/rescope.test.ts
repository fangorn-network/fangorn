import { describe, it, expect } from "vitest";
import { memoryNetwork } from "./test/testbed.js";

// Fangorn.rescope: a stitch moved to another follow list, its added repos' heads read from the registry.
describe("rescope", () => {
	it("follows a changed list from the same place in the log, reading added repos' heads, not the log", async () => {
		const net = memoryNetwork();
		const [alice, indexer] = await Promise.all([net.client(), net.client()]);
		for (const repo of ["shop", "blog", "cards"]) {
			await alice.initRepo(repo);
			await alice.uploadBatch(repo, [
				{ id: "x", type: "t", payload: { repo } },
			]);
		}
		const A = alice.getAddress().toLowerCase();
		const before = [`${A}/shop`, `${A}/cards`],
			after = [`${A}/shop`, `${A}/blog`];
		const s1 = await indexer.restitch(before);

		const registry = indexer.getRegistry();
		const log = registry.log.bind(registry);
		registry.log = () =>
			Promise.reject(new Error("pruned history unavailable"));
		const s2 = await indexer.rescope(s1, after, [
			{ publisher: alice.getAddress(), repo: "blog" },
		]);
		registry.log = log;

		const repos = async (s: string) =>
			(await indexer.stitchHeads(s)).map((h) => h.repo).sort();
		expect(await repos(s2)).toEqual(["blog", "shop"]);
		expect((await indexer.readStitch(s2)).t).toBe(
			(await indexer.readStitch(s1)).t,
		);
		expect((await indexer.readStitch(s2)).root).toBe(
			(await indexer.readStitch(await indexer.restitch(after))).root,
		);
		// nothing to change: the same stitch
		expect(await indexer.rescope(s2, after)).toBe(s2);
	});
});
