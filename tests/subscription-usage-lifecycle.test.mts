import assert from "node:assert/strict";
import fs from "node:fs";
import test, { type TestContext } from "node:test";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { HttpStatusError } from "../extensions/subscription/http.ts";
import subscriptionUsage, {
	codexCfg,
	deepseekCfg,
	MissingCredentialError,
	opencodeCfg,
	resolveRefreshTargets,
	usageProviderCfgs,
} from "../extensions/subscription-usage.ts";

/**
 * Stored logins for the fake Pi registry below, keyed by provider like Pi's
 * auth.json. `usageCredentials` swaps it per test; tests mutate it in place to
 * log in or out mid-test.
 */
let storedAuth: Record<string, unknown> = {};

/** Pi's own env variables per provider (the fake mirrors pi-ai's `envApiKeyAuth`). */
const PI_ENV: Record<string, string> = {
	"opencode-go": "OPENCODE_API_KEY",
	deepseek: "DEEPSEEK_API_KEY",
	openai: "OPENAI_API_KEY",
};

/** The registry slice the extension reads: a stored login wins over the environment. */
const fakeRegistry = {
	async getProviderAuth(provider: string) {
		const stored = storedAuth[provider] as { type?: string; key?: string; access?: string };
		if (stored) {
			const apiKey = stored.type === "oauth" ? stored.access : stored.key;
			return apiKey ? { auth: { apiKey } } : undefined;
		}
		const fromEnv = PI_ENV[provider] ? process.env[PI_ENV[provider]] : undefined;
		return fromEnv ? { auth: { apiKey: fromEnv } } : undefined;
	},
	getProviderAuthStatus(provider: string) {
		const fromEnv = PI_ENV[provider] ? process.env[PI_ENV[provider]] : undefined;
		return { configured: provider in storedAuth || Boolean(fromEnv) };
	},
	isUsingOAuth({ provider }: { provider: string }) {
		return (storedAuth[provider] as { type?: string } | undefined)?.type === "oauth";
	},
};

async function flush() {
	// Drain the scheduler's async cache/read/write continuations without real timers.
	for (let i = 0; i < 60; i++) await Promise.resolve();
}

function harness(t: TestContext, mode = "bars") {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
	t.mock.method(Math, "random", () => 0.5);
	t.mock.method(console, "error", () => {});
	t.mock.method(fs, "readFileSync", () => JSON.stringify({ mode }));
	t.mock.method(fs.promises, "readFile", async () => "{}");
	t.mock.method(fs.promises, "mkdir", async () => undefined);
	t.mock.method(fs.promises, "writeFile", async () => {});
	t.mock.method(fs.promises, "rename", async () => {});
	t.mock.method(fs.promises, "unlink", async () => {});
	let watchListener: (curr: fs.Stats, prev: fs.Stats) => void;
	const watch = t.mock.method(fs, "watchFile", (...args: unknown[]) => {
		watchListener = args.at(-1) as typeof watchListener;
		return {};
	});
	const unwatch = t.mock.method(fs, "unwatchFile", () => {});
	// Every provider is mocked: `/usage refresh` fans out by default, so an
	// unmocked provider would attempt a real network request.
	const fetch = t.mock.method(codexCfg, "fetchUsage", async () => ({ windows: { "5h": 12 } }));
	const providerFetches = {
		"opencode-go": t.mock.method(opencodeCfg, "fetchUsage", async () => ({
			windows: { rolling: 5 },
		})),
		"openai-codex": fetch,
		deepseek: t.mock.method(deepseekCfg, "fetchUsage", async () => ({
			windows: {},
			balance: { currency: "USD", total: 12.34 },
		})),
	};
	const events = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const commands = new Map<
		string,
		{ handler(args: string, ctx: ExtensionCommandContext): Promise<void> }
	>();
	const statuses = new Map<string, string | undefined>();
	const ctx = {
		model: { provider: "openai-codex", id: "gpt-5" },
		modelRegistry: fakeRegistry,
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
			notify: () => {},
		},
	} as unknown as ExtensionCommandContext;
	subscriptionUsage({
		on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
			events.set(name, handler),
		registerCommand: (
			name: string,
			command: { handler(args: string, ctx: ExtensionCommandContext): Promise<void> },
		) => commands.set(name, command),
	} as unknown as ExtensionAPI);
	async function event(name: string) {
		await events.get(name)!({}, ctx);
		await flush();
	}
	t.after(async () => {
		await event("session_shutdown");
	});
	return {
		watch,
		unwatch,
		fetch,
		providerFetches,
		statuses,
		ctx,
		event,
		commands,
		get watchListener() {
			return watchListener;
		},
	};
}

function usageCredentials(t: TestContext, auth: Record<string, unknown> = {}) {
	const names = [
		"OPENCODE_API_KEY",
		"DEEPSEEK_API_KEY",
		"OPENAI_API_KEY",
		"OPENAI_CODEX_TOKEN",
		"CODEX_ACCESS_TOKEN",
		"CHATGPT_ACCESS_TOKEN",
	];
	for (const name of names) {
		const value = process.env[name];
		delete process.env[name];
		t.after(() => {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		});
	}
	storedAuth = auth;
	t.after(() => {
		storedAuth = {};
	});
}

test("OpenAI credential detection rejects API keys and Codex token variables", async (t) => {
	const { hasUsageCredential } = await import("../extensions/subscription/credentials.ts");
	const auth: Record<string, unknown> = {};
	usageCredentials(t, auth);
	process.env.OPENAI_API_KEY = "api-key";
	process.env.CHATGPT_ACCESS_TOKEN = "codex-alias-token";
	process.env.OPENAI_CODEX_TOKEN = "codex-token";
	assert.equal(hasUsageCredential(fakeRegistry, "openai"), false);
	assert.equal(hasUsageCredential(fakeRegistry, "openai-codex"), true);
	auth.openai = { type: "api_key", key: "api-key" };
	assert.equal(hasUsageCredential(fakeRegistry, "openai"), false);
	auth.openai = { type: "oauth", access: "direct-token", scopes: ["chatgpt.tokens.use.direct"] };
	assert.equal(hasUsageCredential(fakeRegistry, "openai"), true);
});

test("OpenAI ChatGPT OAuth provides details without a footer, quota polling, or cache writes", async (t) => {
	const h = harness(t);
	usageCredentials(t, { openai: { type: "oauth", access: "direct-token" } });
	h.ctx.model = { provider: "openai", id: "gpt-6.1-sol" } as typeof h.ctx.model;
	const network = t.mock.method(globalThis, "fetch", async () => {
		throw new Error("OpenAI usage must not make a network request");
	});
	const writes = t.mock.method(fs.promises, "writeFile", async () => {});
	// Any old cache keyed under openai must not masquerade as the new shared quota.
	t.mock.method(fs.promises, "readFile", async () =>
		JSON.stringify({ openai: { data: { windows: { "5h": 99 } }, fetchedAt: Date.now() } }),
	);
	const notify = t.mock.method(h.ctx.ui, "notify", () => {});
	await h.event("session_start");
	assert.equal(h.statuses.get("openai"), undefined);
	assert.equal(h.watch.mock.callCount(), 0);
	await h.commands.get("usage")!.handler("", h.ctx);
	assert.match(
		notify.mock.calls.at(-1)!.arguments[0]!,
		/Subscription usage — openai \(ChatGPT plan\)/,
	);
	assert.match(notify.mock.calls.at(-1)!.arguments[0]!, /Quota percentages are not available/);
	assert.doesNotMatch(notify.mock.calls.at(-1)!.arguments[0]!, /99%|Updated|resets/);
	for (const target of ["openai", "chatgpt", "active"]) {
		await h.commands.get("usage")!.handler(`refresh ${target}`, h.ctx);
		assert.match(notify.mock.calls.at(-1)!.arguments[0]!, /Usage refresh unavailable for openai/);
	}
	t.mock.timers.tick(60 * 60 * 1000);
	await h.event("agent_settled");
	assert.equal(network.mock.callCount(), 0);
	assert.equal(writes.mock.callCount(), 0);
	for (const mocked of Object.values(h.providerFetches)) assert.equal(mocked.mock.callCount(), 0);
});

test("OpenAI API keys and Codex credentials never count as ChatGPT OAuth", async (t) => {
	const h = harness(t);
	usageCredentials(t, {
		openai: { type: "api_key", key: "api-key" },
		"openai-codex": { type: "oauth", access: "legacy-token" },
	});
	h.ctx.model = { provider: "openai", id: "gpt-6.1-sol" } as typeof h.ctx.model;
	const notify = t.mock.method(h.ctx.ui, "notify", () => {});
	await h.event("session_start");
	assert.equal(h.statuses.get("openai"), undefined);
	await h.commands.get("usage")!.handler("", h.ctx);
	assert.doesNotMatch(
		notify.mock.calls.at(-1)!.arguments[0]!,
		/Subscription usage — openai\s|ChatGPT plan/,
	);
	await h.commands.get("usage")!.handler("refresh openai", h.ctx);
	assert.equal(
		notify.mock.calls.at(-1)!.arguments[0],
		"Usage refresh skipped for openai (no credentials)",
	);
	assert.equal(h.fetch.mock.callCount(), 0);
	assert.equal(h.watch.mock.callCount(), 0);
});

test("OpenAI footer stays hidden through toggles, logout, model switches, and shutdown", async (t) => {
	const h = harness(t);
	const auth: Record<string, unknown> = { openai: { type: "oauth", access: "direct-token" } };
	usageCredentials(t, auth);
	const notify = t.mock.method(h.ctx.ui, "notify", () => {});
	await h.event("session_start");
	assert.match(h.statuses.get("openai-codex")!, /12%/);
	h.ctx.model = { provider: "openai", id: "gpt-6.1-sol" } as typeof h.ctx.model;
	await h.event("model_select");
	assert.equal(h.statuses.get("openai-codex"), undefined);
	assert.equal(h.statuses.get("openai"), undefined);
	assert.equal(h.unwatch.mock.callCount(), 1);
	t.mock.timers.tick(60 * 60 * 1000);
	await flush();
	assert.equal(h.fetch.mock.callCount(), 1); // Codex polling was cancelled
	await h.commands.get("usage")!.handler("toggle off", h.ctx);
	assert.equal(h.statuses.get("openai"), undefined);
	await h.commands.get("usage")!.handler("", h.ctx);
	assert.match(
		notify.mock.calls.at(-1)!.arguments[0]!,
		/Manage usage:.*chatgpt.com\/settings\/usage/,
	);
	assert.match(notify.mock.calls.at(-1)!.arguments[0]!, /Footer hidden/);
	await h.commands.get("usage")!.handler("toggle percent", h.ctx);
	assert.equal(h.statuses.get("openai"), undefined);
	delete auth.openai;
	usageCredentials(t, auth);
	await h.event("agent_settled");
	assert.equal(h.statuses.get("openai"), undefined);
	await h.commands.get("usage")!.handler("", h.ctx);
	assert.equal(notify.mock.calls.at(-1)!.arguments[0], "No subscription providers logged in");
	auth.openai = { type: "oauth", access: "direct-token" };
	usageCredentials(t, auth);
	await h.event("agent_settled");
	assert.equal(h.statuses.get("openai"), undefined);
	await h.event("session_shutdown");
	assert.equal(h.statuses.get("openai"), undefined);
});

test("fan-out refresh reports OpenAI quota unavailability without leaking its footer", async (t) => {
	const h = harness(t);
	usageCredentials(t, { openai: { type: "oauth", access: "direct-token" } });
	const notify = t.mock.method(h.ctx.ui, "notify", () => {});
	await h.event("session_start");
	await h.commands.get("usage")!.handler("refresh all", h.ctx);
	const message = notify.mock.calls.at(-1)!.arguments[0]!;
	assert.match(message, /quota API unavailable: openai/);
	assert.doesNotMatch(message, /failed: openai/);
	assert.equal(h.statuses.get("openai"), undefined);
	assert.match(h.statuses.get("openai-codex")!, /12%/);
});

test("bare usage hides logged-out providers, including stale cached data", async (t) => {
	const h = harness(t);
	usageCredentials(t, { "openai-codex": { type: "oauth", access: "token" } });
	t.mock.method(fs.promises, "readFile", async () =>
		JSON.stringify({
			deepseek: {
				data: { windows: {}, balance: { total: 99, currency: "USD" } },
				fetchedAt: Date.now(),
			},
		}),
	);
	const notify = t.mock.method(h.ctx.ui, "notify", () => {});
	await h.commands.get("usage")!.handler("", h.ctx);
	const text = notify.mock.calls.at(-1)!.arguments[0]!;
	assert.match(text, /openai-codex/);
	assert.doesNotMatch(text, /deepseek|opencode-go/);
	assert.equal(h.fetch.mock.callCount(), 1);
});

test("bare usage accepts environment credentials and reflects logout while hidden", async (t) => {
	const h = harness(t, "off");
	usageCredentials(t);
	process.env.DEEPSEEK_API_KEY = "key";
	const notify = t.mock.method(h.ctx.ui, "notify", () => {});
	await h.commands.get("usage")!.handler("", h.ctx);
	assert.match(notify.mock.calls.at(-1)!.arguments[0]!, /deepseek: no usage data yet/);
	delete process.env.DEEPSEEK_API_KEY;
	await h.commands.get("usage")!.handler("", h.ctx);
	assert.match(notify.mock.calls.at(-1)!.arguments[0]!, /No subscription providers logged in/);
	for (const provider of Object.values(h.providerFetches))
		assert.equal(provider.mock.callCount(), 0);
});

test("usage watcher starts only with a session and shutdown removes only its listener", async (t) => {
	const h = harness(t);
	assert.equal(h.watch.mock.callCount(), 0);
	await h.event("session_start");
	assert.equal(h.watch.mock.callCount(), 1);
	await h.event("session_shutdown");
	const args = h.unwatch.mock.calls[0].arguments;
	assert.equal(args[1], h.watchListener);
});

test("scheduled retries recover after failure while event pokes respect backoff", async (t) => {
	const h = harness(t);
	let attempts = 0;
	h.fetch.mock.mockImplementation(async () => {
		if (++attempts <= 2) throw new Error("temporary outage");
		return { windows: { "5h": 12 } };
	});
	await h.event("session_start");
	assert.equal(attempts, 1);
	await h.event("agent_settled");
	assert.equal(attempts, 1);
	t.mock.timers.tick(20_000);
	await flush();
	assert.equal(attempts, 2);
	t.mock.timers.tick(40_000);
	await flush();
	assert.equal(attempts, 3);
	assert.match(h.statuses.get("openai-codex")!, /12%/);
});

for (const [label, error, retriesOnPoke] of [
	["an auth rejection", () => new HttpStatusError(401), true],
	["an outage", () => new HttpStatusError(503), false],
] as const) {
	test(`after ${label}, the next agent_settled ${retriesOnPoke ? "retries" : "waits for backoff"}`, async (t) => {
		const h = harness(t);
		let attempts = 0;
		h.fetch.mock.mockImplementation(async () => {
			attempts++;
			throw error();
		});
		await h.event("session_start");
		t.mock.timers.tick(20_000);
		await flush();
		t.mock.timers.tick(40_000);
		await flush();
		assert.equal(attempts, 3);
		// The next scheduled retry is 80s out; a poke past the 60s cooldown comes first.
		t.mock.timers.tick(61_000);
		await h.event("agent_settled");
		assert.equal(attempts, retriesOnPoke ? 4 : 3);
	});
}

test("a fetch's own cache write does not trigger a disk resync", async (t) => {
	const h = harness(t);
	let written = "{}";
	t.mock.method(fs.promises, "writeFile", async (_path: unknown, text: unknown) => {
		written = String(text);
	});
	t.mock.method(fs.promises, "readFile", async () => written);
	await h.event("session_start");
	assert.match(h.statuses.get("openai-codex")!, /12%/);
	// Same stamp, different data: a resync would render it, the fix ignores it.
	const own = JSON.parse(written);
	own["openai-codex"].data.windows["5h"] = 55;
	written = JSON.stringify(own);
	h.watchListener({ mtimeMs: 2 } as fs.Stats, { mtimeMs: 1 } as fs.Stats);
	t.mock.timers.tick(100);
	await flush();
	assert.match(h.statuses.get("openai-codex")!, /12%/);
});

test("saving one provider keeps other processes' newer cache entries", async (t) => {
	const { saveDiskCache } = await import("../extensions/subscription/usage-cache.ts");
	t.mock.method(fs.promises, "mkdir", async () => undefined);
	t.mock.method(fs.promises, "rename", async () => {});
	t.mock.method(fs.promises, "unlink", async () => {});
	let written = "";
	t.mock.method(fs.promises, "writeFile", async (_path: unknown, text: unknown) => {
		written = String(text);
	});
	// Another process wrote opencode-go after this one last read the file.
	t.mock.method(fs.promises, "readFile", async () =>
		JSON.stringify({ "opencode-go": { data: { windows: { rolling: 40 } }, fetchedAt: 2_000 } }),
	);
	await saveDiskCache("deepseek", { windows: {}, balance: { currency: "USD", total: 5 } }, 3_000);
	let saved = JSON.parse(written);
	assert.equal(saved["opencode-go"].fetchedAt, 2_000);
	assert.equal(saved.deepseek.fetchedAt, 3_000);
	// A failed read (half-written file) keeps the entries known so far instead of dropping them.
	t.mock.method(fs.promises, "readFile", async () => '{"opencode-go": {');
	await saveDiskCache("openai-codex", { windows: { "5h": 1 } }, 4_000);
	saved = JSON.parse(written);
	assert.deepEqual(Object.keys(saved).sort(), ["deepseek", "openai-codex", "opencode-go"]);
	// An older record on disk never replaces a newer one this process already wrote.
	t.mock.method(fs.promises, "readFile", async () =>
		JSON.stringify({ "openai-codex": { data: { windows: { "5h": 90 } }, fetchedAt: 1_000 } }),
	);
	await saveDiskCache("deepseek", { windows: {}, balance: { currency: "USD", total: 6 } }, 5_000);
	saved = JSON.parse(written);
	assert.equal(saved["openai-codex"].fetchedAt, 4_000);
});

test("manual refresh while hidden does not fetch, render, or start polling", async (t) => {
	const h = harness(t, "off");
	await h.event("session_start");
	await h.commands.get("usage")!.handler("refresh", h.ctx);
	await flush();
	assert.equal(h.fetch.mock.callCount(), 0);
	assert.equal(h.statuses.size, 0);
	t.mock.timers.tick(600_000);
	await flush();
	assert.equal(h.fetch.mock.callCount(), 0);
});

test("hiding usage discards an outstanding provider result", async (t) => {
	const h = harness(t);
	let finish!: (data: { windows: Record<string, number> }) => void;
	h.fetch.mock.mockImplementation(
		() =>
			new Promise<{ windows: Record<string, number> }>((resolve) => {
				finish = resolve;
			}),
	);
	await h.event("session_start");
	await h.commands.get("usage")!.handler("toggle off", h.ctx);
	finish({ windows: { "5h": 12 } });
	await flush();
	assert.equal(h.statuses.get("openai-codex"), undefined);
	t.mock.timers.tick(600_000);
	await flush();
	assert.equal(h.fetch.mock.callCount(), 1);
});

test("disk sync cannot restore polling after shutdown during a cache read", async (t) => {
	const h = harness(t);
	await h.event("session_start");
	let finish!: (data: string) => void;
	t.mock.method(
		fs.promises,
		"readFile",
		() =>
			new Promise<string>((resolve) => {
				finish = resolve;
			}),
	);
	h.watchListener({ mtimeMs: 2 } as fs.Stats, { mtimeMs: 1 } as fs.Stats);
	t.mock.timers.tick(100);
	await flush();
	await h.event("session_shutdown");
	finish(
		JSON.stringify({
			"openai-codex": {
				data: { windows: { "5h": 99 } },
				fetchedAt: Date.now() + 1,
			},
		}),
	);
	await flush();
	assert.equal(h.statuses.get("openai-codex"), undefined);
	t.mock.timers.tick(600_000);
	await flush();
	assert.equal(h.fetch.mock.callCount(), 1);
});

test("/usage shows all logged-in providers", async (t) => {
	const h = harness(t);
	usageCredentials(t, {
		"openai-codex": { type: "oauth", access: "token" },
		"opencode-go": { type: "api_key", key: "key" },
	});
	await h.event("session_start");
	assert.ok(h.commands.has("usage"));
	const notices: string[] = [];
	(h.ctx.ui as unknown as { notify: (msg: string) => void }).notify = (msg: string) =>
		notices.push(msg);
	h.fetch.mock.mockImplementation(async () => ({
		windows: { "5h": 12, weekly: 34 },
		resets: { "5h": Date.now() + 3600_000, weekly: Date.now() + 86400_000 },
		plan: "plus",
	}));
	await h.commands.get("usage")!.handler("", h.ctx);
	await flush();
	const last = notices.at(-1)!;
	assert.match(last, /Subscription usage — openai-codex/);
	assert.match(last, /• 5h: 12%/);
	assert.match(last, /• weekly: 34%/);
	// Configured providers without cached usage still appear.
	assert.match(last, /opencode-go/);
});

test("/usage works while hidden without fetching", async (t) => {
	const h = harness(t, "off");
	usageCredentials(t, { "opencode-go": { type: "api_key", key: "key" } });
	await h.event("session_start");
	const notices: string[] = [];
	(h.ctx.ui as unknown as { notify: (msg: string) => void }).notify = (msg: string) =>
		notices.push(msg);
	await h.commands.get("usage")!.handler("", h.ctx);
	await flush();
	assert.equal(h.fetch.mock.callCount(), 0);
	assert.match(notices.at(-1)!, /opencode-go/);
	assert.match(notices.at(-1)!, /Footer hidden/);
});

test("/usage toggle cycles footer style", async (t) => {
	const h = harness(t);
	await h.event("session_start");
	const notices: string[] = [];
	(h.ctx.ui as unknown as { notify: (msg: string) => void }).notify = (msg: string) =>
		notices.push(msg);
	await h.commands.get("usage")!.handler("toggle", h.ctx);
	await flush();
	assert.match(notices.at(-1)!, /Subscription usage style: percent/);
	await h.commands.get("usage")!.handler("toggle bars", h.ctx);
	await flush();
	assert.match(notices.at(-1)!, /Subscription usage style: bars/);
});

test("/usage refresh force-fetches every provider by default", async (t) => {
	const h = harness(t);
	await h.event("session_start");
	assert.equal(h.fetch.mock.callCount(), 1);
	const notices: string[] = [];
	(h.ctx.ui as unknown as { notify: (msg: string) => void }).notify = (msg: string) =>
		notices.push(msg);
	await h.commands.get("usage")!.handler("refresh", h.ctx);
	await flush();
	// Session start fetched the active provider only; the default refresh
	// fans out to every configured provider.
	assert.equal(h.fetch.mock.callCount(), 2);
	for (const [id, mocked] of Object.entries(h.providerFetches)) {
		if (id === "openai-codex") continue;
		assert.equal(mocked.mock.callCount(), 1, id);
	}
	assert.match(
		notices.at(-1)!,
		/Usage refreshed for opencode-go, openai-codex, deepseek · no credentials: openai/,
	);
});

test("/usage refresh <provider> refreshes only that provider", async (t) => {
	const h = harness(t);
	await h.event("session_start");
	const notices: string[] = [];
	(h.ctx.ui as unknown as { notify: (msg: string) => void }).notify = (msg: string) =>
		notices.push(msg);
	await h.commands.get("usage")!.handler("refresh deepseek", h.ctx);
	await flush();
	assert.equal(h.providerFetches.deepseek.mock.callCount(), 1);
	assert.equal(h.providerFetches["opencode-go"].mock.callCount(), 0);
	assert.equal(h.fetch.mock.callCount(), 1); // session start only
	assert.equal(notices.at(-1), "Usage refreshed for deepseek");
});

test("/usage refresh active and provider aliases target one provider", async (t) => {
	const h = harness(t);
	await h.event("session_start");
	const notices: string[] = [];
	(h.ctx.ui as unknown as { notify: (msg: string) => void }).notify = (msg: string) =>
		notices.push(msg);
	await h.commands.get("usage")!.handler("refresh active", h.ctx);
	await flush();
	assert.equal(notices.at(-1), "Usage refreshed for openai-codex");
	// `codex` is an unambiguous alias for the openai-codex provider.
	await h.commands.get("usage")!.handler("refresh codex", h.ctx);
	await flush();
	assert.equal(notices.at(-1), "Usage refreshed for openai-codex");
	assert.equal(h.providerFetches.deepseek.mock.callCount(), 0);
	assert.equal(h.providerFetches["opencode-go"].mock.callCount(), 0);
});

test("/usage refresh with an unknown target warns without any request", async (t) => {
	const h = harness(t);
	await h.event("session_start");
	const notices: { msg: string; level?: string }[] = [];
	(h.ctx.ui as unknown as { notify: (msg: string, level?: string) => void }).notify = (
		msg,
		level,
	) => notices.push({ msg, level });
	const before = [h.fetch.mock.callCount(), h.providerFetches.deepseek.mock.callCount()];
	await h.commands.get("usage")!.handler("refresh bogus", h.ctx);
	await flush();
	assert.equal(notices.at(-1)!.level, "warning");
	assert.match(notices.at(-1)!.msg, /Unknown usage provider/);
	assert.deepEqual([h.fetch.mock.callCount(), h.providerFetches.deepseek.mock.callCount()], before);
});

test("fan-out refresh writes a footer status for the active provider only", async (t) => {
	const h = harness(t);
	await h.event("session_start");
	await h.commands.get("usage")!.handler("refresh", h.ctx);
	await flush();
	// Providers we are not using must not leak status widgets into the footer.
	for (const cfg of usageProviderCfgs) {
		if (cfg.id === "openai-codex") continue;
		assert.equal(h.statuses.get(cfg.id), undefined, cfg.id);
	}
	assert.match(h.statuses.get("openai-codex")!, /12%/);
});

test("a provider without credentials is reported as skipped, not failed", async (t) => {
	const h = harness(t);
	await h.event("session_start");
	h.providerFetches.deepseek.mock.mockImplementation(async () => {
		throw new MissingCredentialError("no credential for deepseek");
	});
	const notices: string[] = [];
	(h.ctx.ui as unknown as { notify: (msg: string) => void }).notify = (msg: string) =>
		notices.push(msg);
	await h.commands.get("usage")!.handler("refresh", h.ctx);
	await flush();
	assert.match(notices.at(-1)!, /no credentials: openai, deepseek/);
	assert.doesNotMatch(notices.at(-1)!, /failed:/);
});

test("a provider whose fetch rejects is reported as failed", async (t) => {
	const h = harness(t);
	await h.event("session_start");
	h.providerFetches.deepseek.mock.mockImplementation(async () => {
		throw new Error("HTTP 503");
	});
	const notices: string[] = [];
	(h.ctx.ui as unknown as { notify: (msg: string) => void }).notify = (msg: string) =>
		notices.push(msg);
	await h.commands.get("usage")!.handler("refresh", h.ctx);
	await flush();
	assert.match(notices.at(-1)!, /failed: deepseek/);
});

test("/usage help and unknown subcommands notify", async (t) => {
	const h = harness(t);
	await h.event("session_start");
	const notices: string[] = [];
	(h.ctx.ui as unknown as { notify: (msg: string) => void }).notify = (msg: string) =>
		notices.push(msg);
	// Outside TUI, multi-line help goes through the notification channel.
	Object.assign(h.ctx, { hasUI: true, mode: "rpc" });
	await h.commands.get("usage")!.handler("help", h.ctx);
	await h.commands.get("usage")!.handler("bogus", h.ctx);
	await flush();
	assert.match(notices[0], /Subscription usage commands:/);
	assert.match(notices[0], /\/usage toggle/);
	assert.match(notices[1], /Unknown subcommand/);
});

test("event pokes arriving during retry backoff do not postpone the retry deadline", async (t) => {
	const h = harness(t);
	let attempts = 0;
	h.fetch.mock.mockImplementation(async () => {
		if (++attempts === 1) throw new Error("outage");
		return { windows: { "5h": 50 } };
	});

	await h.event("session_start");
	assert.equal(attempts, 1);

	// Poke halfway through the 20s backoff (at 10s)
	t.mock.timers.tick(10_000);
	await h.event("agent_settled");
	assert.equal(attempts, 1);

	// Advance the remaining 10s to reach the original 20s deadline
	t.mock.timers.tick(10_000);
	await flush();
	// The retry must fire at the original 20s deadline, NOT postponed to 30s!
	assert.equal(attempts, 2);
	assert.match(h.statuses.get("openai-codex")!, /50%/);
});

test("toggling usage off aborts active fetch via signal", async (t) => {
	const h = harness(t);
	let receivedSignal: AbortSignal | undefined;
	h.fetch.mock.mockImplementation(async (signal?: AbortSignal) => {
		receivedSignal = signal;
		return new Promise<{ windows: Record<string, number> }>((_, reject) => {
			signal?.addEventListener("abort", () => reject(new Error("aborted")));
		});
	});

	await h.event("session_start");
	assert.ok(receivedSignal);
	assert.equal(receivedSignal.aborted, false);

	await h.commands.get("usage")!.handler("toggle off", h.ctx);
	await flush();
	assert.equal(receivedSignal.aborted, true);
});

test("concurrent model selections coalesce in-flight fetch without duplicate HTTP requests", async (t) => {
	const h = harness(t);
	let finish!: (d: { windows: Record<string, number> }) => void;
	h.fetch.mock.mockImplementation(
		async () =>
			new Promise<{ windows: Record<string, number> }>((resolve) => {
				finish = resolve;
			}),
	);

	await h.event("session_start");
	assert.equal(h.fetch.mock.callCount(), 1);

	// Rapid model selections while request is in flight
	await h.event("model_select");
	await h.event("model_select");
	assert.equal(h.fetch.mock.callCount(), 1);

	finish({ windows: { "5h": 25 } });
	await flush();
	assert.match(h.statuses.get("openai-codex")!, /25%/);
});

test("an in-flight usage fetch renders for the newly selected model", async (t) => {
	const h = harness(t);
	h.ctx.model = { provider: "opencode-go", id: "kimi-k2" } as typeof h.ctx.model;
	let finish!: (data: { windows: Record<string, number> }) => void;
	h.providerFetches["opencode-go"].mock.mockImplementation(
		async () =>
			new Promise<{ windows: Record<string, number> }>((resolve) => {
				finish = resolve;
			}),
	);
	await h.event("session_start");
	h.ctx.model = { provider: "opencode-go", id: "deepseek-v3" } as typeof h.ctx.model;
	await h.event("model_select");
	assert.equal(h.providerFetches["opencode-go"].mock.callCount(), 1);
	finish({ windows: { rolling: 90 } });
	await flush();
	assert.match(h.statuses.get("opencode-go")!, /Peak.*90%/i);
});

for (const initialMode of ["bars", "off"]) {
	test(`enabling usage from ${initialMode} restarts shared-cache watching`, async (t) => {
		const h = harness(t, initialMode);
		await h.event("session_start");
		const previousWatches = h.watch.mock.callCount();
		if (initialMode === "bars") {
			await h.commands.get("usage")!.handler("toggle off", h.ctx);
			assert.equal(h.unwatch.mock.callCount(), 1);
		}
		await h.commands.get("usage")!.handler("toggle bars", h.ctx);
		await flush();
		assert.equal(h.watch.mock.callCount(), previousWatches + 1);
		const previousFetches = h.fetch.mock.callCount();
		t.mock.method(fs.promises, "readFile", async () =>
			JSON.stringify({
				"openai-codex": { data: { windows: { "5h": 77 } }, fetchedAt: Date.now() + 1 },
			}),
		);
		h.watchListener({ mtimeMs: 2 } as fs.Stats, { mtimeMs: 1 } as fs.Stats);
		t.mock.timers.tick(100);
		await flush();
		assert.match(h.statuses.get("openai-codex")!, /77%/);
		assert.equal(h.fetch.mock.callCount(), previousFetches);
	});
}

test("Anthropic models do not trigger subscription usage requests", async (t) => {
	const h = harness(t);
	Object.assign(h.ctx, { model: { provider: "anthropic", id: "claude-opus-5" } });
	await h.event("session_start");
	assert.equal(
		usageProviderCfgs.some((cfg) => cfg.id === "anthropic"),
		false,
	);
	for (const target of ["anthropic", "claude", "claude-code"]) {
		assert.equal(resolveRefreshTargets(target, usageProviderCfgs), undefined);
	}
	for (const provider of Object.values(h.providerFetches)) {
		assert.equal(provider.mock.callCount(), 0);
	}
	assert.equal(h.statuses.get("anthropic"), undefined);
	assert.equal(h.statuses.get("openai-codex"), undefined);
});
