import {
	createPublicClient,
	createWalletClient,
	http,
	toHex,
	type Hash,
	type Hex,
	type PublicClient,
	type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CID } from "multiformats/cid";

import { NetworkConfig, FangornConfig, nonBlank } from "./config.js";
import {
	FangornContext,
	FangornCreateOptions,
	StorageConfig,
} from "./types/index.js";
import { MetadataStorage } from "./providers/storage/types.js";
import {
	mcpTools,
	mintAgent,
	registrationFile,
	retryNonce,
	setAgentFile,
	type AgentCard as Erc8004Card,
} from "./erc8004.js";
import { PinataBackend } from "./providers/storage/pinata.js";
import {
	SignedUrlBackend,
	SignedUrlSigner,
} from "./providers/storage/signed-url.js";
import {
	assertValidRepoName,
	commitUpdate,
	FangornEngine,
	RepoContents,
	RepoDiff,
	RecordInput,
	rootHexFromCid,
	CHECKPOINT_EVERY,
	type SignedUpdate,
	type Stitch,
} from "./engine/index.js";
import {
	PreparedTx,
	SettlementRegistryClient,
	ChainRegistry,
	LogFilter,
	Registry,
	RepoRef,
	UpdateEntry,
	ZERO_HEAD,
} from "./contracts/index.js";
import { CommitFeed } from "./feed.js";

const ZERO_BYTES32 = ZERO_HEAD;

// max number repos held in the cache at once
const NS_CACHE_MAX = 256;

// represents a repo diff (i.e. what changed between two commits)
export interface RepoChange extends RepoDiff {
	repo: string;
	owner: Hex;
	// The commit CID (NEW on-chain tip)
	commitCid: string;
	// the root of the old state of the repo
	oldRoot: Hex;
	// the root of the new (updated) state of the repo
	newRoot: Hex;
	// when the new root was minted onchain
	blockNumber: bigint;
}

export interface SubscribeOptions {
	repo: string;
	/** Publisher whose repo to watch (defaults to this wallet's address). */
	owner?: Hex;
	/**
	 * Replay `StateCommitted` events from this block before going live (the resume
	 * cursor). Omit to start live from the current chain tip — seed initial state
	 * separately via `inspectRepo`.
	 */
	fromBlock?: bigint;
	/** Poll interval (ms) for the live watch over an HTTP transport. */
	pollingInterval?: number;
	/** Abort to stop the subscription and release the watch. */
	signal?: AbortSignal;
	/**
	 * Called for a log entry the stream skips because its commit can't be read
	 * (blocks missing from storage, or not what they claim). Anyone can log such
	 * an entry. Other repos continue streaming. When the same repo next has
	 * readable state, the stream reports its net changes since the last readable
	 * head (or the first observed parent). Defaults to a warning.
	 */
	onSkip?: (err: Error, entry: UpdateEntry) => void;
}

function walletSigner(walletClient: WalletClient): SignedUrlSigner {
	const account = walletClient.account;
	if (!account) {
		throw new Error(
			"Signed-url storage requires a wallet account to sign the access worker's challenge.",
		);
	}
	return {
		address: account.address,
		signMessage: (message) => walletClient.signMessage({ account, message }),
	};
}

function resolveStorage(
	storage: StorageConfig | undefined,
	walletClient: WalletClient,
	config: NetworkConfig,
): MetadataStorage | undefined {
	if (!storage) return undefined;
	if ("backend" in storage) return storage.backend;
	// A blank gateway (an unset CLI field) means the network's: public ipfs.io answers 429.
	if ("pinata" in storage)
		return new PinataBackend(
			storage.pinata.jwt,
			nonBlank(storage.pinata.gateway) ?? config.ipfsGateway,
		);
	if ("signedUrl" in storage) {
		// The hosted worker, which bills the signing publisher's quota. Blank (an
		// unset CLI field) counts as unset. A chain without one (Base, for now) gets
		// null: the client still reads, and refuses uploads when one is attempted.
		const workerUrl =
			nonBlank(storage.signedUrl.workerUrl) ??
			nonBlank(config.signedUrlWorker) ??
			null;
		return new SignedUrlBackend(
			workerUrl,
			walletSigner(walletClient),
			nonBlank(storage.signedUrl.gateway) ?? config.ipfsGateway,
		);
	}
	throw new Error(
		`Invalid storage config: must be { pinata: … }, { signedUrl: … } or { backend: … }, got ${JSON.stringify(storage)}`,
	);
}

/**
 * The A2A extension a repo's agent card carries. Its params name the repo the
 * card speaks for: `{ chainId, dataRegistry, publisher, repo }`.
 */
export const FANGORN_REPO_EXTENSION = "https://fangorn.network/a2a/repo/v1";

/**
 * The record that binds a repo to its agent card: `{ url }`, at this id in the
 * repo. Only the publisher can commit it, so it plays the part an on-chain
 * pointer would.
 */
export const CARD_RECORD = "@card";

/**
 * The part of an A2A agent card `discoverCard` reads. A card's other fields
 * (skills, endpoints and so on) pass through untouched.
 */
export interface AgentCard {
	name?: string;
	description?: string;
	url?: string;
	capabilities?: {
		extensions?: { uri: string; params?: Record<string, unknown> }[];
	};
	[key: string]: unknown;
}

export class Fangorn {
	private readonly ctx: FangornContext;

	private _engine: FangornEngine | null = null;

	private _feed: CommitFeed | null = null;

	private _settlement: SettlementRegistryClient | null = null;

	/**
	 * The repo cache
	 * Insertion order = LRU order
	 */
	private readonly nsCache = new Map<
		string,
		{ tip: string | null; contents: RepoContents }
	>();

	private constructor(ctx: FangornContext) {
		this.ctx = ctx;
	}

	get engine(): FangornEngine {
		if (!this.ctx.metadataStorage) {
			throw new Error(
				"fangorn.engine requires storage configurations. Pass { pinata: { ... } } to Fangorn.create()",
			);
		}

		this._engine ??= new FangornEngine(
			this.ctx.metadataStorage,
			this.ctx.registry,
			{ leanCars: this.ctx.leanCars },
		);
		return this._engine;
	}

	/**
	 * Static creation of a new Fangorn client
	 *
	 * @param options
	 * @returns the client
	 */
	static create(options: FangornCreateOptions): Fangorn {
		if (!options.privateKey && !options.walletClient) {
			throw new Error("Either privateKey or walletClient must be provided");
		}

		const config: NetworkConfig = options.config ?? FangornConfig;

		const walletClient =
			options.walletClient ??
			createWalletClient({
				account: privateKeyToAccount(options.privateKey ?? "0x0"),
				chain: config.chain,
				transport: http(config.rpcUrl),
			});

		const publicClient = createPublicClient({
			chain: config.chain,
			transport: http(config.rpcUrl, config.rpcRetry),
		}) as PublicClient;

		const ctx: FangornContext = {
			config,
			walletClient,
			publicClient,
			metadataStorage: undefined,
			registry:
				options.registry ??
				new ChainRegistry(config, publicClient, walletClient),
			leanCars: options.leanCars,
		};
		ctx.metadataStorage = resolveStorage(options.storage, walletClient, config);
		return new Fangorn(ctx);
	}

	/**
	 * Empties a repo: one commit of the empty state on top of the head. History
	 * stays (a head never goes back to zero), and so do the old records: the new
	 * head still names them as history.
	 */
	async reset(repo: string) {
		const publisher = this.getAddress();
		const head = await this.engine.resolveHeadCommit(publisher, repo);
		const { commitCid } = await this.createCommit({
			repo,
			base: head,
			records: [],
			replace: true,
		});
		return this.engine.pushCommit(publisher, repo, commitCid);
	}

	/** Stage records into one commit on top of `base`, a checkpoint every CHECKPOINT_EVERY positions. */
	private async createCommit(opts: {
		repo: string;
		base: CID | null;
		records: { id?: string; type: string; payload: unknown }[];
		deletes?: string[];
		replace?: boolean;
		/** whose head this commit advances; defaults to this client's account */
		publisher?: Hex;
	}) {
		const { publisher, ...rest } = opts;
		const { pos } = await this.ctx.registry.headAt({
			publisher: publisher ?? this.getAddress(),
			repo: opts.repo,
		});
		return this.engine.createCommit({
			...rest,
			checkpoint: (pos + 1) % CHECKPOINT_EVERY === 0,
			// Payloads are objects (field names → values); wrap anything else.
			records: rest.records.map((r) => ({
				id: r.id,
				type: r.type,
				payload:
					r.payload &&
					typeof r.payload === "object" &&
					!Array.isArray(r.payload)
						? (r.payload as Record<string, unknown>)
						: { value: r.payload },
			})),
		});
	}

	/**
	 * Allocates a repo in the publisher's root map.
	 * A no-op (no on-chain tx) if the repo is already initialized.
	 */
	async initRepo(repoName: string) {
		assertValidRepoName(repoName);
		const publisher = this.getAddress();

		if (await this.engine.repoExists(publisher, repoName)) {
			return {
				cid: undefined,
				commitCid: undefined,
				txHash: undefined,
				alreadyInitialized: true as const,
			};
		}

		// Continue the publisher's on-chain history with a commit that adds the
		// repo (as an empty tree) to the root map.
		const head = await this.engine.resolveHeadCommit(publisher, repoName);
		const { commitCid } = await this.createCommit({
			repo: repoName,
			base: head,
			records: [],
		});
		const { txHash } = await this.engine.pushCommit(
			publisher,
			repoName,
			commitCid,
		);

		return {
			cid: commitCid.toString(),
			commitCid: commitCid.toString(),
			txHash,
			alreadyInitialized: false as const,
		};
	}

	/**
	 * Put one record and settle it on-chain in a single shot. `id` defaults to
	 * a random one, so repeated calls add records; pass an id to update one.
	 */
	async upload(repoName: string, payload: unknown, type: string, id?: string) {
		const publisher = this.getAddress();
		const head = await this.engine.resolveHeadCommit(publisher, repoName);
		// can't upload to a zero-state chain.
		if (!head) {
			throw new Error(
				`Repository '${repoName}' does not exist. Call initRepo() prior to uploading.`,
			);
		}

		const { commitCid, recordCids } = await this.createCommit({
			repo: repoName,
			base: head,
			records: [{ id, type, payload }],
		});
		const { txHash } = await this.engine.pushCommit(
			publisher,
			repoName,
			commitCid,
		);

		const [[recordId, payloadCid]] = Object.entries(recordCids);
		return {
			id: recordId,
			payloadCid,
			commitCid: commitCid.toString(),
			txHash,
		};
	}

	/**
	 * Puts many records (and deletes some, by id) under one repo in a
	 * single commit, instead of one tx per record. Built in memory and persisted
	 * as ONE CAR upload plus one commit block, then settled in a single
	 * fast-forward tx. Relations are records too: give them `src`/`dst` `Ref`s.
	 */
	async uploadBatch(
		repoName: string,
		records: RecordInput[],
		deletes: string[] = [],
	) {
		assertValidRepoName(repoName);
		if (records.length === 0 && deletes.length === 0) {
			throw new Error("uploadBatch requires at least one record or delete");
		}

		const publisher = this.getAddress();
		const head = await this.engine.resolveHeadCommit(publisher, repoName);
		if (!head) {
			throw new Error(
				`Repository '${repoName}' does not exist. Call initRepo() prior to uploading.`,
			);
		}

		const { commitCid, recordCids } = await this.createCommit({
			repo: repoName,
			base: head,
			records,
			deletes,
		});

		const { txHash } = await this.engine.pushCommit(
			publisher,
			repoName,
			commitCid,
		);

		return {
			commitCid: commitCid.toString(),
			txHash,
			recordCids,
		};
	}

	// ── Git-native flow: local commit → push, plus history/diff/clone ──────────
	//
	// These decouple building state from the on-chain settle. `commit` snapshots
	// data into a new commit object (durable in storage, but the on-chain head is
	// untouched — like writing to `.git/objects`); `push` fast-forwards the
	// on-chain head to a local commit (the permissioned ref update).

	/**
	 * Build a new commit (no on-chain tx) that puts/deletes records in
	 * `repo` on top of `parent` (a commit CID string, or undefined for a
	 * root commit). The commit and its CAR are uploaded to storage, so a later
	 * `push` — even in a separate process — can settle it.
	 */
	async commit(opts: {
		repo: string;
		records?: RecordInput[];
		deletes?: string[];
		parent?: string;
		/** Snapshot semantics: the staged records replace the repo's previous contents. */
		replace?: boolean;
	}): Promise<{
		commitCid: string;
		parent: string | null;
		root: string;
		recordCids: Record<string, string>;
	}> {
		assertValidRepoName(opts.repo);
		const parentCid = opts.parent ? CID.parse(opts.parent) : null;

		const { commitCid, root, recordCids } = await this.createCommit({
			repo: opts.repo,
			base: parentCid,
			records: opts.records ?? [],
			deletes: opts.deletes,
			replace: opts.replace,
		});

		return {
			commitCid: commitCid.toString(),
			parent: parentCid?.toString() ?? null,
			root: root.toString(),
			recordCids,
		};
	}

	/**
	 * Build a commit on top of `owner`'s current on-chain head and return it
	 * together with the UNSIGNED settlement tx — the self-custodial publish path.
	 *
	 * `commit` + `push` assume the caller holds the publishing key. A relay server
	 * doesn't: it builds and pins the commit with a keyless service wallet, then
	 * hands the tx to the user's browser wallet to sign. The head only moves when
	 * the publisher themselves signs, so the server is never a trusted party.
	 *
	 * Nothing is on-chain when this returns. The commit and its CAR are durable in
	 * storage, so if the user never signs, the result is an orphaned commit — junk
	 * in IPFS, not a corrupted timeline.
	 */
	async prepareCommit(opts: {
		/** The publisher whose head advances — NOT this client's service wallet. */
		owner: Hex;
		repo: string;
		records?: RecordInput[];
		deletes?: string[];
		/** Snapshot semantics: the staged records replace the repo's contents. */
		replace?: boolean;
	}): Promise<{
		commitCid: string;
		oldRoot: Hex;
		newRoot: Hex;
		staged: { records: number; deletes: number };
		tx: PreparedTx;
		recordCids: Record<string, string>;
	}> {
		assertValidRepoName(opts.repo);
		const registry = this.ctx.registry;

		const oldRoot = await registry.head({
			publisher: opts.owner,
			repo: opts.repo,
		});
		const { commitCid, recordCids } = await this.createCommit({
			repo: opts.repo,
			base:
				oldRoot === ZERO_BYTES32
					? null
					: CID.parse(this.engine.commitCidFromRootHex(oldRoot)),
			records: opts.records ?? [],
			deletes: opts.deletes,
			replace: opts.replace,
			publisher: opts.owner,
		});

		const newRoot = rootHexFromCid(commitCid);
		return {
			commitCid: commitCid.toString(),
			oldRoot,
			newRoot,
			staged: {
				records: opts.records?.length ?? 0,
				deletes: opts.deletes?.length ?? 0,
			},
			tx: await registry.prepareUpdate(
				opts.owner,
				commitUpdate(await this.engine.getCommit(commitCid)),
			),
			recordCids,
		};
	}

	/**
	 * Settle a local commit as the on-chain head of `repo`. Its parent must be
	 * the current head (see `FangornEngine.pushCommit`). Each repo has its own
	 * timeline, so pushes to different repos never contend.
	 */
	async push(
		repo: string,
		commitCid: string,
	): Promise<{ txHash: string; onChainTip: string }> {
		const { txHash, onChainTip } = await this.engine.pushCommit(
			this.getAddress(),
			repo,
			CID.parse(commitCid),
		);
		return { txHash, onChainTip: onChainTip.toString() };
	}

	/**
	 * `push`, signed instead of sent: anyone holding the result can settle it with
	 * `relayPush`, paying the gas.
	 */
	async signPush(repo: string, commitCid: string): Promise<SignedUpdate> {
		return this.engine.signCommit(
			this.getAddress(),
			repo,
			CID.parse(commitCid),
		);
	}

	relayPush(signed: SignedUpdate): Promise<Hash> {
		return this.engine.relayCommit(signed);
	}

	/** The owner's current on-chain tip for a repo, or null if they have none. */
	async onChainTip(owner: Hex, repo: string): Promise<string | null> {
		const cid = await this.engine.resolveHeadCommit(owner, repo);
		return cid ? cid.toString() : null;
	}

	/**
	 * A publisher's repo at its latest head, cached against that head.
	 *
	 * Reading a repo walks its whole record tree from the root. The tip is one
	 * cheap contract read and only moves on publish, so it doubles as the cache
	 * key: no TTL to tune, no invalidation to remember after a settle, and never
	 * stale.
	 *
	 * LRU-bounded so an always-on process can't accumulate every repo it
	 * ever touched. The durable copy is on-chain — an evicted entry re-walks.
	 * ponytail: fixed entry count, not byte-aware; switch to a size budget if a
	 * few huge repos blow memory before the count cap bites.
	 */
	async readRepo(
		owner: Hex,
		repo: string,
	): Promise<{ tip: string | null; contents: RepoContents }> {
		const key = `${owner.toLowerCase()}/${repo}`;
		const tip = await this.headCommit({ publisher: owner, repo });

		const hit = this.nsCache.get(key);
		if (hit?.tip === tip) {
			this.nsCache.delete(key); // TODO: promote to MRU?
			this.nsCache.set(key, hit);
			return hit;
		}

		const entry = {
			tip,
			contents: await this.engine.listAt(tip ? CID.parse(tip) : null),
		};
		this.nsCache.delete(key);
		this.nsCache.set(key, entry);
		if (this.nsCache.size > NS_CACHE_MAX) {
			const oldest = this.nsCache.keys().next().value;
			if (oldest !== undefined) this.nsCache.delete(oldest);
		}
		return entry;
	}

	/** The commit at a repo's head, or null for a repo never written. */
	private async headCommit(ref: RepoRef): Promise<string | null> {
		const head = await this.ctx.registry.head(ref);
		return head === ZERO_BYTES32
			? null
			: this.engine.commitCidFromRootHex(head);
	}

	/**
	 * Every (publisher, repo) at its latest head, from one scan of the update log.
	 * Narrow it with `repo` (every publisher's `docs`) or `owner`, filtered on-chain.
	 *
	 * ponytail: scans the whole log from `fromBlock`; an indexer's sub-log once
	 * that is too slow.
	 */
	async repos(
		opts: { repo?: string; owner?: Hex; fromBlock?: bigint } = {},
	): Promise<{ owner: Hex; repo: string; root: Hex; blockNumber: bigint }[]> {
		const registry = this.ctx.registry;
		const entries = await registry.log(
			{ publisher: opts.owner, repo: opts.repo },
			opts.fromBlock ?? this.ctx.config.fromBlock,
		);
		// Entries arrive oldest-first, so the last update per repo wins.
		const latest = new Map<
			string,
			{ owner: Hex; repo: string; root: Hex; blockNumber: bigint }
		>();
		for (const e of entries) {
			latest.set(`${e.publisher.toLowerCase()}/${e.repo}`, {
				owner: e.publisher,
				repo: e.repo,
				root: e.head,
				blockNumber: e.t,
			});
		}
		return [...latest.values()];
	}

	/**
	 * Resolve a repo from its agent card URL alone, and prove the card speaks for it.
	 *
	 * The card names its repo in the `FANGORN_REPO_EXTENSION` A2A extension, but
	 * anyone can serve a card that names any repo. So the card is trusted only if
	 * the repo's `@card` record, which only its publisher can commit, points
	 * back at this exact URL. The comparison is exact string equality, so a
	 * trailing slash or a different host counts as a different card.
	 */
	async discoverCard(
		cardUrl: string,
	): Promise<{ card: AgentCard; publisher: Hex; repo: string }> {
		const res = await fetch(cardUrl, { signal: AbortSignal.timeout(10_000) });
		if (!res.ok)
			throw new Error(`agent card ${cardUrl}: HTTP ${String(res.status)}`);
		const card = (await res.json()) as AgentCard;

		const ext = card.capabilities?.extensions?.find(
			(e) => e.uri === FANGORN_REPO_EXTENSION,
		);
		if (!ext)
			throw new Error(
				`agent card ${cardUrl} has no ${FANGORN_REPO_EXTENSION} extension`,
			);
		const p = ext.params ?? {};
		if (
			typeof p.publisher !== "string" ||
			!/^0x[0-9a-fA-F]{40}$/.test(p.publisher)
		) {
			throw new Error(`agent card ${cardUrl}: publisher is not an address`);
		}
		if (typeof p.repo !== "string" || !p.repo)
			throw new Error(`agent card ${cardUrl}: repo is not a repo name`);
		// Checked before the binding: a card from another deployment would
		// otherwise fail as "not bound", which sends the reader looking for a forgery.
		const registry = this.ctx.config.dataRegistryContractAddress;
		if (
			p.chainId !== this.ctx.config.caip2 ||
			typeof p.dataRegistry !== "string" ||
			p.dataRegistry.toLowerCase() !== registry.toLowerCase()
		) {
			throw new Error(
				`agent card ${cardUrl} is for chain ${String(p.chainId)} / DataRegistry ${String(p.dataRegistry)}, not this client's`,
			);
		}

		const publisher = p.publisher as Hex;
		const bound = await this.cardOf(publisher, p.repo);
		if (bound !== cardUrl) {
			throw new Error(
				`agent card ${cardUrl} is not bound to ${publisher}/${p.repo}: its ${CARD_RECORD} record is ${bound ? `"${bound}"` : "unset"}`,
			);
		}
		return { card, publisher, repo: p.repo };
	}

	/** The card URL a repo's `@card` record points at, or undefined for none. */
	async cardOf(publisher: Hex, repo: string): Promise<string | undefined> {
		if (!(await this.headCommit({ publisher, repo }))) return undefined;
		const url = (await this.engine.readRecord(publisher, repo, CARD_RECORD))
			?.payload.url;
		return typeof url === "string" ? url : undefined;
	}

	/**
	 * Point one of your repos at its agent card, by committing its `@card` record.
	 * Returns the transaction, or undefined if it already points there.
	 */
	async setCard(repo: string, cardUrl: string): Promise<Hash | undefined> {
		if ((await this.cardOf(this.getAddress(), repo)) === cardUrl)
			return undefined;
		const { txHash } = await this.uploadBatch(repo, [
			{ id: CARD_RECORD, type: "card", payload: { url: cardUrl } },
		]);
		return txHash;
	}

	/**
	 * `subscribeAll` as ONE shared, ref-counted subscription (see `CommitFeed`), for
	 * anywhere more than one consumer wants the same stream.
	 */
	feed(opts: { pollingInterval?: number } = {}): CommitFeed {
		this._feed ??= new CommitFeed(
			(signal, fromBlock, onSkip) =>
				this.subscribeAll({ ...opts, signal, fromBlock, onSkip }),
			undefined,
			() => this.ctx.registry.clock(),
		);
		return this._feed;
	}

	/** Walk commit history from `head` (newest first). */
	async *log(
		head: string,
		max?: number,
	): AsyncGenerator<{
		cid: string;
		parent: string | null;
		epoch: number;
		root: string;
	}> {
		for await (const { cid, commit } of this.engine.walkParents(
			CID.parse(head),
			max,
		)) {
			yield {
				cid: cid.toString(),
				parent: commit.parent?.toString() ?? null,
				epoch: commit.epoch,
				root: commit.root.toString(),
			};
		}
	}

	/** Show a commit and what it changed vs. its parent. */
	async show(commitCid: string) {
		return this.engine.diffCommit(CID.parse(commitCid));
	}

	/** A stitch (WHITEPAPER_1 §4) to the current head of a repo, at `key` if given. */
	stitchTo(publisher: Hex, repo: string, key?: string): Promise<Stitch> {
		return this.engine.stitchTo(publisher, repo, key);
	}

	/** Check a stitch against the registry, and resolve what it names. */
	checkStitch(s: Stitch) {
		return this.engine.checkStitch(s, this.ctx.config.fromBlock);
	}

	/**
	 * Build or update a stitch across the repos `patterns` match (see `stitchFilter`),
	 * from the update log. Pass the previous stitch to update it. Returns the stitch's CID.
	 * `upTo` folds only up to that block, for a catch-up in bounded steps; a step that ends
	 * before the head needs an RPC that serves historical state. Throws if the log read
	 * doesn't match the contract's log root (see `FangornEngine.restitch`).
	 */
	async restitch(
		patterns: string[],
		prev?: string,
		upTo?: bigint,
	): Promise<string> {
		const cid = await this.engine.restitch(
			prev ? CID.parse(prev) : null,
			stitchFilter(patterns),
			this.ctx.config.fromBlock,
			upTo,
		);
		return cid.toString();
	}

	/**
	 * The stitch `prev` over the repos `patterns` match now (see `stitchFilter`),
	 * without reading the log: its repos the patterns no longer match are dropped, and
	 * each repo in `add` joins at its current head on the registry (one read each, no
	 * history). It stays at `prev`'s place in the log, so the next `restitch(patterns, …)`
	 * folds only what came since. For an indexer whose follow list changed: name in
	 * `add` the repos it now follows that `prev` didn't. Returns `prev` when nothing changes.
	 */
	async rescope(
		prev: string,
		patterns: string[],
		add: RepoRef[] = [],
	): Promise<string> {
		const registry = this.getRegistry();
		const heads = await Promise.all(
			add.map(async (r) => ({ ...r, head: await registry.head(r) })),
		);
		const cid = await this.engine.rescope(
			CID.parse(prev),
			stitchFilter(patterns),
			heads,
		);
		return cid.toString();
	}

	/**
	 * A stitch's tree root, and the log it was folded from: n entries up to block t,
	 * with root `logRoot`.
	 */
	async readStitch(stitch: string) {
		const s = await this.engine.readStitch(CID.parse(stitch));
		return { root: s.root.toString(), n: s.n, t: s.t, logRoot: s.logRoot };
	}

	/** Check a stitch against the contract's log root, rebuilding it under the same patterns. */
	verifyStitch(stitch: string, patterns: string[]): Promise<boolean> {
		return this.engine.verifyStitch(
			CID.parse(stitch),
			stitchFilter(patterns),
			this.ctx.config.fromBlock,
		);
	}

	/** The head commit a stitch holds for a repo, or null if it doesn't include it. */
	async stitchedHead(
		stitch: string,
		publisher: Hex,
		repo: string,
	): Promise<string | null> {
		const head = await this.engine.stitchedHead(
			CID.parse(stitch),
			publisher,
			repo,
		);
		return head?.toString() ?? null;
	}

	/** Every repo a stitch holds, at its head (the on-chain digest, as `repoDiff` takes it). */
	async stitchHeads(stitch: string) {
		return (await this.engine.stitchHeads(CID.parse(stitch))).map((h) => ({
			publisher: h.publisher,
			repo: h.repo,
			head: toHex(h.head.multihash.digest),
		}));
	}

	/**
	 * Lists every record currently committed under a repo, resolved
	 * from the publisher's on-chain root — useful for verifying what actually
	 * made it into the repository, as opposed to what a given call staged.
	 */
	async inspectRepo(repoName: string): Promise<RepoContents> {
		return this.engine.listRepo(this.getAddress(), repoName);
	}

	// ── Subscription: a light client over the commit stream ────────────────────
	//
	// Each `publisher:repo` pair is its own on-chain timeline, and the registry
	// indexes both parts of it, so a subscription is a topic filter: one repo
	// (`{ owner, repo }`), one publisher (`{ owner }`), or every repo (`{}` — see
	// `subscribeAll`). For each
	// commit we diff the repo's record map against the previous root and emit
	// only when that slice actually changed. Reads logs straight from the RPC node
	// and resolves diffs from content-addressed storage (one CAR download per
	// push): no subgraph, no indexer.

	/**
	 * Stream changes to one publisher's repo. Optionally replays from
	 * `fromBlock` first (resume cursor), then watches live until the `signal`
	 * aborts. Each yielded change carries `blockNumber` — persist it to resume
	 * exactly where you left off.
	 */
	subscribe(opts: SubscribeOptions): AsyncGenerator<RepoChange> {
		return this.streamCommits(
			{ publisher: opts.owner ?? this.getAddress(), repo: opts.repo },
			opts,
		);
	}

	/**
	 * Stream changes to every repo of every publisher. Narrow it with `repo`
	 * (every publisher's `docs`) or `owner` (one publisher's repos).
	 */
	subscribeAll(
		opts: Omit<SubscribeOptions, "repo"> & { repo?: string } = {},
	): AsyncGenerator<RepoChange> {
		return this.streamCommits({ publisher: opts.owner, repo: opts.repo }, opts);
	}

	/** Shared catch-up-then-live loop behind `subscribe` and `subscribeAll`. */
	private async *streamCommits(
		filter: LogFilter,
		opts: Omit<SubscribeOptions, "repo" | "owner">,
	): AsyncGenerator<RepoChange> {
		const registry = this.ctx.registry;

		// Dedupe across the catch-up (getLogs) and live (watch) paths, which can
		// overlap around the current tip.
		const seen = new Set<string>();
		// The last head yielded per repo, to diff across a dropped entry.
		const lastHead = new Map<string, Hex>();

		// Live events buffer here from the moment we subscribe, so nothing emitted
		// during catch-up is lost.
		const buffer: UpdateEntry[] = [];
		let wake: (() => void) | null = null;

		// Grouping out-of-band state changes into an object so TypeScript's
		// control flow analyzer tracks updates across asynchronous tick boundaries.
		const subState = {
			failure: null as Error | null,
			stopped: false,
		};

		const signal = () => {
			const w = wake;
			wake = null;
			w?.();
		};

		const unwatch = registry.watch(
			filter,
			(log) => {
				buffer.push(log);
				signal();
			},
			(err) => {
				subState.failure = err;
				signal();
			},
			opts.pollingInterval,
		);

		const onAbort = () => {
			subState.stopped = true;
			signal();
		};
		opts.signal?.addEventListener("abort", onAbort);

		try {
			if (opts.fromBlock !== undefined) {
				for (const log of await registry.log(filter, opts.fromBlock)) {
					if (seen.has(log.id)) continue;
					seen.add(log.id);
					const change = await this.readChange(log, lastHead, opts.onSkip);
					if (change) yield change;
				}
			}

			while (!subState.stopped) {
				if (subState.failure) {
					throw subState.failure;
				}

				if (buffer.length === 0) {
					await new Promise<void>((res) => {
						wake = res;
					});
					continue;
				}

				const log = buffer.shift();
				if (!log) continue; // Safe fallback guard replacing forbidden '!' assertion

				if (seen.has(log.id)) continue;
				seen.add(log.id);
				const change = await this.readChange(log, lastHead, opts.onSkip);
				if (change) yield change;
			}
		} finally {
			unwatch();
			opts.signal?.removeEventListener("abort", onAbort);
		}
	}

	/** `toRepoChange`, skipping (and reporting) an entry whose commit can't be read. */
	private async readChange(
		log: UpdateEntry,
		lastHead: Map<string, Hex>,
		onSkip?: (err: Error, entry: UpdateEntry) => void,
	): Promise<RepoChange | null> {
		try {
			return await this.toRepoChange(log, lastHead);
		} catch (e) {
			const err = e instanceof Error ? e : new Error(String(e));
			if (onSkip) onSkip(err, log);
			else
				console.warn(
					`[fangorn] skipped ${log.publisher}/${log.repo} head ${log.head} (block ${log.t.toString()}): ${err.message}`,
				);
			return null;
		}
	}

	/**
	 * Resolve a log entry into a repo change, or null if the repo's records did
	 * not change.
	 *
	 * The commit itself names its repo, which must be the one the entry was
	 * logged under, or the publisher settled a commit for one repo against
	 * another's timeline.
	 *
	 * The diff runs from the last head this stream saw for the repo, not from
	 * the entry's parent. If an entry was dropped (an RPC that left out a log),
	 * the two differ, and diffing from the entry's parent would skip what the
	 * dropped entry changed.
	 */
	private async toRepoChange(
		log: UpdateEntry,
		lastHead: Map<string, Hex>,
	): Promise<RepoChange | null> {
		const key = `${log.publisher.toLowerCase()}/${log.repo}`;
		const oldRoot = lastHead.get(key) ?? log.parent;
		// Keep the starting parent even if the first read fails.
		lastHead.set(key, oldRoot);
		const declared = await this.engine.repoOf(log.head);
		if (declared !== log.repo) {
			throw new Error(
				`commit ${log.head} declares repo "${declared}", which does not match the repo it was committed to ("${log.repo}")`,
			);
		}
		const diff = await this.engine.repoDiff(
			oldRoot === ZERO_BYTES32 ? null : oldRoot,
			log.head,
			{ useEventDiff: oldRoot === log.parent },
		);
		// Only once read: an unreadable head must not become the next diff's base.
		lastHead.set(key, log.head);
		if (!diff.puts.length && !diff.deletes.length) return null;

		return {
			repo: log.repo,
			owner: log.publisher,
			commitCid: this.engine.commitCidFromRootHex(log.head),
			oldRoot,
			newRoot: log.head,
			blockNumber: log.t,
			...diff,
		};
	}

	getConfig(): NetworkConfig {
		return this.ctx.config;
	}

	/** Heads and the update log: the registry of WHITEPAPER_1 §3.2. */
	getRegistry(): Registry {
		return this.ctx.registry;
	}

	getSettlementRegistry(): SettlementRegistryClient {
		const address = this.ctx.config.settlementRegistryContractAddress;
		if (!address)
			throw new Error("No SettlementRegistry is deployed on this network.");
		this._settlement ??= new SettlementRegistryClient(
			address,
			this.ctx.publicClient,
			this.ctx.walletClient,
		);
		return this._settlement;
	}

	/**
	 * Register a repo as an ERC-8004 agent from its card, and point the repo at
	 * the card (`setCard`). The registration file is pinned with this client's storage, so a
	 * browser wallet on signed-URL storage needs no Pinata JWT.
	 *
	 * `update` re-files an agent already minted (its token id) from the card as it is
	 * now, minting nothing. `skipRegister` only binds the card. A binding that already
	 * points at `cardUrl` is left alone.
	 */
	async registerAgent(
		cardUrl: string,
		opts: {
			repo: string;
			mcp?: string;
			update?: bigint;
			skipRegister?: boolean;
		},
	): Promise<{ card: Erc8004Card; agentId?: bigint; txHash?: Hash }> {
		const res = await fetch(cardUrl);
		if (!res.ok)
			throw new Error(`card at ${cardUrl} returned ${String(res.status)}`);
		const card = (await res.json()) as Partial<Erc8004Card>;
		if (!card.name || !card.description)
			throw new Error("card is missing `name` or `description`");
		const named = { ...card, name: card.name, description: card.description };

		let agentId: bigint | undefined;
		if (!opts.skipRegister) {
			const c = {
				chain: this.ctx.config.chain,
				publicClient: this.ctx.publicClient,
				walletClient: this.ctx.walletClient,
				storage: this.getStorage(),
			};
			const chainId = this.ctx.config.caip2;
			const mcp = opts.mcp
				? { endpoint: opts.mcp, tools: await mcpTools(opts.mcp) }
				: undefined;
			const file = (id: bigint) =>
				registrationFile({ cardUrl, card: named, chainId, agentId: id, mcp });
			const { update } = opts;
			if (update !== undefined) {
				agentId = update;
				await retryNonce(() => setAgentFile(c, update, file(update)));
			} else {
				// Not retried: a second mint would make a second agent.
				const id = await mintAgent(c);
				agentId = id;
				try {
					await retryNonce(() => setAgentFile(c, id, file(id)));
				} catch (e) {
					throw Object.assign(
						new Error(
							`agent ${String(chainId)}:${String(agentId)} was minted but its registration file was not set (${(e as Error).message}); ` +
								`finish it with registerAgent(cardUrl, { update: ${String(agentId)}n })`,
						),
						{ agentId },
					);
				}
			}
		}

		const txHash = await retryNonce(() => this.setCard(opts.repo, cardUrl));
		return { card: named, agentId, txHash };
	}

	getStorage(): MetadataStorage {
		if (!this.ctx.metadataStorage) {
			throw new Error(
				"storage is not configured. Pass { pinata: { ... } } or { signedUrl: { ... } } to Fangorn.create()",
			);
		}
		return this.ctx.metadataStorage;
	}

	/**
	 * Swap the storage backend at runtime — e.g. move from access-worker signed
	 * URLs to your own Pinata JWT (or back). Rebuilds the engine on next use so it
	 * picks up the new backend.
	 */
	setStorage(storage: StorageConfig): void {
		this.ctx.metadataStorage = resolveStorage(
			storage,
			this.ctx.walletClient,
			this.ctx.config,
		);
		this._engine = null;
	}

	getWalletClient(): WalletClient {
		return this.ctx.walletClient;
	}

	getAddress(): Hex {
		const address = this.ctx.walletClient.account?.address;
		if (!address) throw new Error("No account connected to wallet client");
		return address;
	}
}

/**
 * Which repos a stitch covers. A pattern is `publisher/repo`, a repo name (every
 * publisher's), `*` (every repo), or `/regex/` matched against `publisher/repo`
 * (publisher lowercased).
 */
export function stitchFilter(
	patterns: string[],
): (publisher: Hex, repo: string) => boolean {
	const tests = patterns.map((p) => {
		if (p === "*") return () => true;
		if (p.length > 2 && p.startsWith("/") && p.endsWith("/")) {
			const re = new RegExp(p.slice(1, -1));
			return (id: string) => re.test(id);
		}
		const i = p.indexOf("/");
		const want = i < 0 ? null : `${p.slice(0, i).toLowerCase()}${p.slice(i)}`;
		return (id: string, repo: string) => (want ? id === want : repo === p);
	});
	return (publisher, repo) => {
		const id = `${publisher.toLowerCase()}/${repo}`;
		return tests.some((t) => t(id, repo));
	};
}
