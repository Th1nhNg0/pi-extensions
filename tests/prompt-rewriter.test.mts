import assert from "node:assert/strict";
import fs from "node:fs";
import test, { type TestContext } from "node:test";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import promptRewriter, {
	assistantText,
	buildUserContent,
	excerptRecentContext,
	formatHelp,
	formatLastRewrite,
	isEscapePress,
	missingProtectedTokens,
	modelRefCandidates,
	normalizeThinking,
	normalizeTimeout,
	parseModelRef,
	parseRewriteArgs,
	protectedTokens,
	readEnv,
	resolvePrefs,
	REWRITER_SYSTEM_PROMPT,
	rewriteMaxTokens,
	sanitizeRewrite,
	storedPrefs,
} from "../extensions/prompt-rewriter.ts";

const START = 1_800_000_000_000;

const REWRITE_ENV_KEYS = [
	"PI_REWRITE_MODEL",
	"PI_REWRITE_CONTEXT",
	"PI_REWRITE_THINKING",
	"PI_REWRITE_TIMEOUT_MS",
] as const;

interface HarnessOptions {
	/** Raw prefs file body; used to exercise malformed JSON. */
	rawPrefs?: string;
	env?: Record<string, string | undefined>;
	branch?: unknown[];
	hasUI?: boolean;
	mode?: "tui" | "rpc" | "json" | "print";
	/** false: no model exists; a function: only the refs it accepts exist. */
	findModel?: boolean | ((provider: string, modelId: string) => boolean);
	hasAuth?: boolean;
	/** Models the menu lists as available. */
	available?: Array<{ provider: string; id: string; name: string; label?: string }>;
	/** What the rewrite model replies with, or a function of the request. */
	reply?: string | ((request: string) => string);
	/** Override the whole model call, e.g. to hang or fail. */
	streamResult?: () => Promise<unknown>;
}

/**
 * Harness around the extension's registered events and command.
 * fs is mocked so prefs never touch the real ~/.pi/agent directory.
 */
function harness(t: TestContext, options: HarnessOptions = {}) {
	const savedEnv = new Map<string, string | undefined>();
	for (const key of [...REWRITE_ENV_KEYS, ...Object.keys(options.env ?? {})]) {
		if (savedEnv.has(key)) {
			continue;
		}
		savedEnv.set(key, process.env[key]);
		delete process.env[key];
	}
	for (const [key, value] of Object.entries(options.env ?? {})) {
		if (value !== undefined) {
			process.env[key] = value;
		}
	}
	t.after(() => {
		for (const [key, value] of savedEnv) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	});

	const errors: string[] = [];
	t.mock.method(console, "error", (message: unknown) => {
		errors.push(String(message));
	});
	t.mock.method(fs, "readFileSync", () => options.rawPrefs ?? JSON.stringify({}));
	t.mock.method(fs.promises, "mkdir", async () => undefined);
	// Emulate the fs so atomic prefs writes land where the assertions expect them.
	const files = new Map<string, string>();
	let prefSaves = 0;
	t.mock.method(fs.promises, "writeFile", async (filePath: unknown, data: unknown) => {
		files.set(String(filePath), String(data));
	});
	t.mock.method(fs.promises, "rename", async (from: unknown, to: unknown) => {
		const data = files.get(String(from));
		if (data === undefined) {
			throw new Error("ENOENT");
		}
		files.delete(String(from));
		files.set(String(to), data);
		prefSaves += 1;
	});
	t.mock.method(fs.promises, "unlink", async (filePath: unknown) => {
		files.delete(String(filePath));
	});
	const prefsEntries = (): Array<{ path: string; data: string }> =>
		[...files]
			.filter(([filePath]) => filePath.endsWith("prompt-rewriter-prefs.json"))
			.map(([filePath, data]) => ({ path: filePath, data }));

	const requests: Array<{
		systemPrompt: unknown;
		userText: string;
		options: Record<string, unknown>;
	}> = [];
	const statuses = new Map<string, string | undefined>();
	const notifications: Array<{ text: string; level: string | undefined }> = [];
	const editorWrites: string[] = [];
	const editors: Array<{ title: string; prefill: string }> = [];
	let editorText = "";

	const replyText = (userText: string): string => {
		// The model sees the wrapped request; a test reply normally wants just the prompt.
		const request = extractRequestBlock(userText) || userText;
		if (typeof options.reply === "function") {
			return options.reply(request);
		}
		return options.reply ?? `Improve the auth flow: ${request}`;
	};
	const callModel = (
		context: { systemPrompt?: string; messages?: unknown[] },
		streamOptions: Record<string, unknown>,
	) => {
		const userText = extractRequestText(context.messages);
		requests.push({ systemPrompt: context.systemPrompt, userText, options: streamOptions });
		if (options.streamResult) {
			return options.streamResult();
		}
		return Promise.resolve({
			stopReason: "stop",
			content: [{ type: "text", text: replyText(userText) }],
		});
	};

	const streamedModels: unknown[] = [];
	const registry: Record<string, unknown> = {
		find: (provider: string, modelId: string) => {
			const exists =
				typeof options.findModel === "function"
					? options.findModel(provider, modelId)
					: options.findModel !== false;
			return exists ? { provider, id: modelId } : undefined;
		},
		hasConfiguredAuth: () => options.hasAuth ?? true,
		getAvailable: () => options.available ?? [],
		streamSimple: (model: unknown, context: never, streamOptions: never) => {
			streamedModels.push(model);
			return { result: () => callModel(context, streamOptions) };
		},
	};

	const inputHandlers = new Set<(data: string) => { consume?: boolean } | undefined>();
	const ctx = {
		mode: options.mode ?? "rpc",
		hasUI: options.hasUI ?? true,
		cwd: "/tmp/project",
		model: { provider: "anthropic", id: "claude-sonnet-4-5" },
		modelRegistry: registry,
		sessionManager: { getBranch: () => options.branch ?? [] },
		isIdle: () => true,
		signal: undefined,
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setStatus: (key: string, text: string | undefined) => {
				statuses.set(key, text);
			},
			notify: (text: string, level?: string) => {
				notifications.push({ text, level });
			},
			setEditorText: (text: string) => {
				editorWrites.push(text);
				editorText = text;
			},
			getEditorText: () => editorText,
			onTerminalInput: (handler: (data: string) => { consume?: boolean } | undefined) => {
				inputHandlers.add(handler);
				return () => inputHandlers.delete(handler);
			},
			editor: async (title: string, prefill: string) => {
				editors.push({ title, prefill });
				return undefined;
			},
		},
	} as unknown as ExtensionCommandContext;
	// After /new, /resume, a fork or a reload Pi invalidates the old context:
	// every call on it throws.
	let stale = false;
	const liveUi = (ctx as unknown as { ui: Record<string, unknown> }).ui;
	(ctx as unknown as { ui: unknown }).ui = new Proxy(liveUi, {
		get(target, key) {
			if (stale) throw new Error("This extension ctx is stale after session replacement");
			return target[key as string];
		},
	});

	const events = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const commands = new Map<
		string,
		{ description?: string; handler(args: string, ctx: ExtensionCommandContext): Promise<void> }
	>();

	promptRewriter({
		on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
			events.set(name, handler);
		},
		registerCommand: (
			name: string,
			command: {
				description?: string;
				handler(args: string, ctx: ExtensionCommandContext): Promise<void>;
			},
		) => {
			commands.set(name, command);
		},
	} as unknown as ExtensionAPI);

	events.get("session_start")?.({}, ctx);

	return {
		ctx,
		statuses,
		errors,
		notifications,
		editorWrites,
		editors,
		get prefWrites() {
			return prefsEntries();
		},
		get prefSaves() {
			return prefSaves;
		},
		requests,
		streamedModels,
		events,
		commands,
		/** Make every UI call on the context throw, as Pi does after session replacement. */
		invalidate() {
			stale = true;
		},
		setEditorText(text: string) {
			editorText = text;
		},
		/** Simulate raw terminal input; returns whether a listener consumed it. */
		press(data: string): boolean {
			let consumed = false;
			for (const handler of [...inputHandlers]) {
				if (handler(data)?.consume) consumed = true;
			}
			return consumed;
		},
		get inputListeners() {
			return inputHandlers.size;
		},
		getEditorText() {
			return editorText;
		},
		async fire(name: string, event: unknown = {}): Promise<unknown> {
			const handler = events.get(name);
			assert.ok(handler, `no handler registered for ${name}`);
			return await handler(event, ctx);
		},
		async command(args: string): Promise<void> {
			const entry = commands.get("rewrite");
			assert.ok(entry, "rewrite command not registered");
			await entry.handler(args, ctx);
		},
		lastNotification(): { text: string; level: string | undefined } {
			const last = notifications.at(-1);
			assert.ok(last, "no notification recorded");
			return last;
		},
		savedPrefs(): Record<string, unknown> {
			const last = prefsEntries().at(-1);
			assert.ok(last, "no prefs write recorded");
			return JSON.parse(String(last.data)) as Record<string, unknown>;
		},
	};
}

function extractRequestText(messages: unknown[] | undefined): string {
	const first = messages?.[0] as { content?: Array<{ text?: string }> } | undefined;
	return first?.content?.[0]?.text ?? "";
}

function extractRequestBlock(userText: string): string {
	return /<request>\n([\s\S]*?)\n<\/request>/.exec(userText)?.[1] ?? "";
}

const ROUGH_PROMPT = "make the auth flow better";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test("a prefs file yields only the valid settings it holds", () => {
	assert.deepEqual(storedPrefs(undefined), {});
	assert.deepEqual(storedPrefs({ model: "openai/gpt-5.2", context: false }), {
		model: "openai/gpt-5.2",
		context: false,
	});
	assert.deepEqual(storedPrefs({ model: null }), { model: null });
	// Bad values are dropped, never trusted.
	assert.deepEqual(storedPrefs({ model: "not-a-ref", context: 3 }), {});
	assert.deepEqual(storedPrefs("nope"), {});
	assert.deepEqual(resolvePrefs(undefined, {}), { model: null, context: true });
	assert.deepEqual(resolvePrefs({ model: "not-a-ref", context: 3 }, {}), {
		model: null,
		context: true,
	});
});

test("stored settings win; env values seed unset settings", () => {
	const env = readEnv({
		PI_REWRITE_MODEL: "openai/gpt-5.2-mini",
		PI_REWRITE_CONTEXT: "0",
		PI_REWRITE_THINKING: "low",
		PI_REWRITE_TIMEOUT_MS: "5000",
	});
	assert.deepEqual(resolvePrefs({ model: null, context: true }, env), {
		model: null,
		context: true,
	});
	assert.deepEqual(resolvePrefs({}, env), {
		model: "openai/gpt-5.2-mini",
		context: false,
	});
	assert.deepEqual(resolvePrefs({ model: "anthropic/claude-sonnet", context: false }, env), {
		model: "anthropic/claude-sonnet",
		context: false,
	});
	assert.equal(env.thinking, "low");
	assert.equal(env.timeoutMs, 5000);
	assert.equal(readEnv({}).model, undefined);
});

test("env parsers reject junk", () => {
	assert.equal(normalizeThinking("MINIMAL"), "minimal");
	assert.equal(normalizeThinking("off"), "off");
	// "default" was the old name, and always meant no thinking.
	assert.equal(normalizeThinking("default"), "off");
	assert.equal(normalizeThinking("none"), "off");
	assert.equal(normalizeThinking("extreme"), undefined);
	assert.equal(normalizeTimeout("250"), 1000);
	assert.equal(normalizeTimeout("0"), undefined);
	assert.equal(normalizeTimeout("nope"), undefined);
	assert.equal(readEnv({}).thinking, "minimal");
});

test("parseModelRef splits provider and model only once", () => {
	assert.deepEqual(parseModelRef("openai/gpt-5.2"), { provider: "openai", modelId: "gpt-5.2" });
	assert.deepEqual(parseModelRef("openrouter/anthropic/claude"), {
		provider: "openrouter",
		modelId: "anthropic/claude",
	});
	assert.equal(parseModelRef("gpt-5.2"), undefined);
	assert.equal(parseModelRef("/model"), undefined);
	assert.equal(parseModelRef("provider/"), undefined);
});

test("model references try every split, since provider and model ids may hold slashes", () => {
	assert.deepEqual(modelRefCandidates("openrouter/anthropic/claude"), [
		{ provider: "openrouter", modelId: "anthropic/claude" },
		{ provider: "openrouter/anthropic", modelId: "claude" },
	]);
	assert.deepEqual(modelRefCandidates("gpt-5"), []);
	assert.deepEqual(modelRefCandidates("a//b"), [
		{ provider: "a", modelId: "/b" },
		{ provider: "a/", modelId: "b" },
	]);
});

test("protected tokens cover the things a rewrite must not touch", () => {
	const tokens = protectedTokens(
		"fix `parseRewriteArgs` in src/core/model-registry.ts, run `npm test -- --watch`, set PI_REWRITE_TIMEOUT_MS=5000, and check readThroughput in BadgeState",
	);
	assert.ok(tokens.includes("parseRewriteArgs"));
	assert.ok(tokens.includes("src/core/model-registry.ts"));
	assert.ok(tokens.includes("npm test -- --watch"));
	assert.ok(tokens.includes("PI_REWRITE_TIMEOUT_MS"));
	assert.ok(tokens.includes("readThroughput"));
	assert.ok(tokens.includes("BadgeState"));
	assert.equal(protectedTokens("either/or and/or he/she").includes("and/or"), false);
	// Plain word pairs and dates are prose, not paths.
	assert.deepEqual(protectedTokens("support read/write and client/server on 12/25"), []);
	for (const path of ["./build", "~/notes", "@scope/pkg", "v1/users", "src/lib/util", "a-b/c"]) {
		assert.deepEqual(protectedTokens(`look at ${path} first`), [path], path);
	}
	assert.deepEqual(protectedTokens("see src/a.ts."), ["src/a.ts"]);
	// Sentence punctuation and quotes after a URL are not part of it.
	for (const text of [
		"see https://github.com/acme/app/issues/12.",
		'open "https://github.com/acme/app/issues/12"',
		"(https://github.com/acme/app/issues/12)",
		"https://github.com/acme/app/issues/12, then fix it",
	]) {
		assert.deepEqual(protectedTokens(text), ["https://github.com/acme/app/issues/12"], text);
	}
	assert.deepEqual(missingProtectedTokens("edit src/a.ts", "edit src/b.ts"), ["src/a.ts"]);
	assert.deepEqual(missingProtectedTokens("edit src/a.ts", "edit src/a.ts now"), []);
});

test("sanitizeRewrite strips wrappers and rejects unsafe output", () => {
	const wrapped = sanitizeRewrite(
		"make it better",
		"```\nImprove the button contrast in src/button.ts.\n```",
	);
	assert.equal(wrapped.ok, true);
	assert.equal(wrapped.ok && wrapped.text, "Improve the button contrast in src/button.ts.");

	const labelled = sanitizeRewrite(
		"make it better",
		"Rewritten prompt: Improve the button contrast.",
	);
	assert.equal(labelled.ok, true);
	assert.equal(labelled.ok && labelled.text, "Improve the button contrast.");

	const sentence = sanitizeRewrite(
		"make it better",
		"Sure, here's the improved prompt: Improve it.",
	);
	assert.equal(sentence.ok, true);
	assert.equal(sentence.ok && sentence.text, "Improve it.");

	const unchanged = sanitizeRewrite("make it better", "  make it better\n");
	assert.deepEqual(unchanged, { ok: true, text: "make it better", changed: false });

	assert.equal(sanitizeRewrite("hi", "").ok, false);
	assert.deepEqual(sanitizeRewrite("edit src/a.ts", "edit the file"), {
		ok: false,
		reason: "dropped src/a.ts",
	});
	assert.equal(
		sanitizeRewrite(
			"keep ```\ncode\n``` intact",
			"keep ```\ncode\n``` intact\n\nand more ```\nfence\n```",
		).ok,
		false,
	);
	assert.deepEqual(sanitizeRewrite("short prompt", `${"padding ".repeat(200)}`), {
		ok: false,
		reason: "grew too much",
	});
	assert.deepEqual(
		sanitizeRewrite(`${"This is a reasonably long sentence. ".repeat(8)}`, "Do it."),
		{ ok: false, reason: "lost content" },
	);
	assert.deepEqual(sanitizeRewrite("make it better", "Sure! I can rewrite that for you."), {
		ok: false,
		reason: "answered instead of rewriting",
	});
});

test("sanitizeRewrite accepts faithful rewrites the old checks rejected", () => {
	const url = sanitizeRewrite(
		"look at https://github.com/acme/app/issues/12. it is broken",
		"Fix the bug reported in https://github.com/acme/app/issues/12",
	);
	assert.equal(url.ok, true);
	const words = sanitizeRewrite("make read/write faster", "Speed up read and write operations.");
	assert.equal(words.ok, true);

	// A prompt that is one fenced block keeps its fence; an echo is "unchanged".
	const fenced = "```\nTypeError: x is undefined\n    at main (src/app.ts:3)\n```";
	assert.deepEqual(sanitizeRewrite(fenced, fenced), { ok: true, text: fenced, changed: false });
	const explained = sanitizeRewrite(fenced, `Fix this error:\n\n${fenced}`);
	assert.equal(explained.ok, true);
	assert.equal(
		sanitizeRewrite(fenced, "TypeError: x is undefined at main (src/app.ts:3)").ok,
		false,
	);
});

test("sanitizeRewrite strips the chatter models wrap around a rewrite", () => {
	for (const raw of [
		"**Rewritten prompt:**\n\nImprove the button contrast.",
		"**Rewritten prompt**: Improve the button contrast.",
		"## Rewritten Prompt\n\nImprove the button contrast.",
		"<request>\nImprove the button contrast.\n</request>",
		'"Improve the button contrast."',
		"\u201cImprove the button contrast.\u201d",
		"Rewritten prompt:\n```\nImprove the button contrast.\n```",
	]) {
		const outcome = sanitizeRewrite("make the button better", raw);
		assert.deepEqual(
			outcome,
			{ ok: true, text: "Improve the button contrast.", changed: true },
			JSON.stringify(raw),
		);
	}
	// Quotes inside the text mean it is not one quotation.
	const quoted = sanitizeRewrite("rename it", '"old" becomes "new"');
	assert.equal(quoted.ok && quoted.text, '"old" becomes "new"');
	// What the original itself starts with is the prompt, not a wrapper.
	const labelled = sanitizeRewrite("Updated: the config loader", "Updated: the config loader");
	assert.deepEqual(labelled, { ok: true, text: "Updated: the config loader", changed: false });
	const quote = '"Make it pop" is all the client said';
	assert.deepEqual(sanitizeRewrite(quote, quote), { ok: true, text: quote, changed: false });
});

test("commentary blocks are not part of the rewrite", () => {
	const commentary = JSON.stringify({ v: 1, id: "msg_1", phase: "commentary" });
	const final = JSON.stringify({ v: 1, id: "msg_2", phase: "final_answer" });
	assert.equal(
		assistantText({
			content: [
				{ type: "text", text: "Let me rewrite that.", textSignature: commentary },
				{ type: "thinking", thinking: "hmm" },
				{ type: "text", text: "Improve the auth flow.", textSignature: final },
			],
		}),
		"Improve the auth flow.",
	);
	assert.equal(
		assistantText({ content: [{ type: "text", text: "Plain.", textSignature: "sig-opaque" }] }),
		"Plain.",
	);
});

test("the output cap fits the longest accepted rewrite plus the thinking budget", () => {
	// 400 characters minimum, at two characters a token, plus a margin.
	assert.equal(rewriteMaxTokens(20, "off"), 456);
	assert.equal(rewriteMaxTokens(20, "minimal"), 456 + 1024);
	// A 12k-character prompt may come back up to three times as long.
	assert.equal(rewriteMaxTokens(12_000, undefined), 18_256);
	assert.equal(rewriteMaxTokens(12_000, "high"), 18_256 + 16_384);
	// The model's own output limit wins.
	assert.equal(rewriteMaxTokens(12_000, "high", 8_192), 8_192);
});

test("Esc is recognized in every encoding Pi's terminals send", () => {
	for (const data of [
		"\x1b",
		"\x1b[27u",
		"\x1b[27;1u",
		"\x1b[27;1:1u",
		"\x1b[27;1:2u",
		"\x1b[27;65u", // Caps Lock on
		"\x1b[27;129:1u", // Num Lock on
		"\x1b[27;1;27~",
	]) {
		assert.equal(isEscapePress(data), true, JSON.stringify(data));
	}
	for (const data of [
		"\x1b[27;1:3u", // release
		"\x1b[27;5u", // Ctrl+Esc
		"\x1b[27;2;27~", // Shift+Esc
		"\x1b[13u",
		"\x1b[A",
		"a",
		"\x1b\x1b",
	]) {
		assert.equal(isEscapePress(data), false, JSON.stringify(data));
	}
});

test("conversation excerpts stay small, labelled, and reference-only", () => {
	const branch = [
		{ type: "custom", customType: "x" },
		{
			type: "message",
			message: { role: "user", content: [{ type: "text", text: "first question" }] },
		},
		{
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "answer one" }] },
		},
		{
			type: "message",
			message: { role: "toolResult", content: [{ type: "text", text: "ignored" }] },
		},
		{
			type: "message",
			message: { role: "user", content: [{ type: "text", text: "y".repeat(900) }] },
		},
		{
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "answer two" }] },
		},
	];
	const excerpt = excerptRecentContext(branch);
	assert.ok(excerpt);
	assert.ok(excerpt!.includes("Assistant: answer two"));
	assert.ok(excerpt!.includes("User: y"));
	assert.ok(!excerpt!.includes("ignored"));
	assert.ok((excerpt!.match(/User:/g) ?? []).length <= 3);
	assert.ok(excerpt!.length < 3 * 700 + 40, "excerpt stays truncated");
	assert.equal(excerptRecentContext([]), undefined);
	assert.equal(
		excerptRecentContext([{ type: "message", message: { role: "user", content: "  " } }]),
		undefined,
	);
});

test("the rewrite request carries the request and optional context", () => {
	const plain = buildUserContent("make it better");
	assert.ok(plain.includes("<request>\nmake it better\n</request>"));
	assert.ok(!plain.includes("<recent_conversation>"));

	const withContext = buildUserContent("  make it better  ", {
		context: "User: earlier\n\nAssistant: ok",
	});
	assert.ok(withContext.includes("<recent_conversation>"));
	assert.ok(withContext.includes("Do not rewrite it"));
	assert.ok(withContext.includes("<request>\nmake it better\n</request>"));
	assert.ok(withContext.startsWith("<recent_conversation>"));
});

test("command arguments map to actions", () => {
	assert.deepEqual(parseRewriteArgs(""), { action: "improve", text: "" });
	assert.deepEqual(parseRewriteArgs("make it better"), {
		action: "improve",
		text: "make it better",
	});
	assert.deepEqual(parseRewriteArgs("help"), { action: "help" });
	assert.deepEqual(parseRewriteArgs("?"), { action: "help" });
	assert.deepEqual(parseRewriteArgs("last"), { action: "last" });
	assert.deepEqual(parseRewriteArgs("model openai/gpt-5.2"), {
		action: "model",
		value: "openai/gpt-5.2",
	});
	assert.deepEqual(parseRewriteArgs("model reset"), { action: "model", value: "reset" });
	assert.deepEqual(parseRewriteArgs("model"), { action: "model", value: undefined });
	assert.deepEqual(parseRewriteArgs("context off"), { action: "context", value: false });
	assert.deepEqual(parseRewriteArgs("auto on"), { action: "improve", text: "auto on" });
	assert.deepEqual(parseRewriteArgs("lang en"), { action: "improve", text: "lang en" });
	assert.deepEqual(parseRewriteArgs("context"), { action: "context", value: undefined });
	// One word that is not a model reference is a prompt: Pi already cleared the editor.
	assert.deepEqual(parseRewriteArgs("model gpt-5"), { action: "improve", text: "model gpt-5" });
	assert.deepEqual(parseRewriteArgs("model validation"), {
		action: "improve",
		text: "model validation",
	});
});

test("parseRewriteArgs keeps prompts that start with a subcommand word", () => {
	for (const prompt of [
		"help me fix the login bug",
		"? why does the build fail",
		"last commit broke tests, find why",
		"context menu is broken on mobile",
		"context on the login page is lost after refresh",
		"model the user table in prisma",
	]) {
		assert.deepEqual(parseRewriteArgs(prompt), { action: "improve", text: prompt });
	}
});

test("formatters describe the last outcome and current settings", () => {
	assert.equal(formatLastRewrite(undefined), "No prompt rewrite yet.");

	const rewritten = formatLastRewrite({
		kind: "rewritten",
		original: ROUGH_PROMPT,
		text: "Improve the auth flow.",
		at: START,
	});
	assert.ok(rewritten.startsWith("rewritten · "));
	assert.ok(rewritten.includes("Original:"));
	assert.ok(rewritten.includes("Rewritten:"));
	assert.ok(rewritten.includes("Improve the auth flow."));

	const unavailable = formatLastRewrite({
		kind: "unavailable",
		original: ROUGH_PROMPT,
		reason: "timed out",
		at: START,
	});
	assert.ok(unavailable.includes("Reason: timed out"));
	assert.ok(!unavailable.includes("Rewritten:"));

	const unchanged = formatLastRewrite({ kind: "unchanged", original: ROUGH_PROMPT, at: START });
	assert.ok(!unchanged.includes("Rewritten:"), "the original is not labelled as a rewrite");
	assert.match(unchanged, /already clear/);

	const help = formatHelp(
		{ model: "openai/gpt-5.2", context: false },
		readEnv({ PI_REWRITE_THINKING: "low" }),
	);
	assert.ok(help.includes("model: openai/gpt-5.2"));
	assert.ok(help.includes("context: off"));
	assert.ok(help.includes("thinking: low"));
	assert.ok(help.includes("timeout: 15000ms"));
	assert.ok(!help.includes("auto"));
});

test("the system prompt forbids commentary and demands verbatim tokens", () => {
	assert.ok(REWRITER_SYSTEM_PROMPT.includes("You are a rewriter, not an assistant"));
	assert.ok(REWRITER_SYSTEM_PROMPT.includes("Output only the rewritten prompt"));
	assert.ok(REWRITER_SYSTEM_PROMPT.includes("Verbatim tokens"));
	assert.ok(REWRITER_SYSTEM_PROMPT.includes("Never invent"));
});

// ---------------------------------------------------------------------------
// Registration surface
// ---------------------------------------------------------------------------

test("the extension registers one command and the session events, nothing else", (t) => {
	const h = harness(t);
	assert.deepEqual([...h.commands.keys()], ["rewrite"]);
	assert.deepEqual([...h.events.keys()].sort(), ["session_shutdown", "session_start"]);
	assert.equal(
		h.events.has("input"),
		false,
		"no automatic rewriting: nothing hooks prompt submission",
	);
});

// ---------------------------------------------------------------------------
// Review-first flows
// ---------------------------------------------------------------------------

test("/rewrite <prompt> loads the improved text into the editor", async (t) => {
	const h = harness(t, { mode: "rpc", reply: () => "Improve the auth flow in src/auth.ts." });
	await h.command(ROUGH_PROMPT);
	assert.deepEqual(h.editorWrites, ["Improve the auth flow in src/auth.ts."]);
	assert.match(h.lastNotification().text, /review it and press Enter/);
	assert.equal(h.getEditorText(), "Improve the auth flow in src/auth.ts.");
	assert.equal(h.requests.length, 1);
	assert.equal(h.requests[0].systemPrompt, REWRITER_SYSTEM_PROMPT);
	assert.equal(extractRequestBlock(h.requests[0].userText), ROUGH_PROMPT);
	assert.equal(h.requests[0].options.cacheRetention, "none");
	assert.equal(h.requests[0].options.reasoning, "minimal");
	assert.equal(typeof h.requests[0].options.sessionId, "string");
	// The rewrite is only a draft: the status line is handed back clean.
	assert.equal(h.statuses.get("prompt-rewriter"), undefined);
});

test("/rewrite without a prompt always asks for one", async (t) => {
	for (const mode of ["tui", "rpc"] as const) {
		const h = harness(t, { mode });
		h.setEditorText(ROUGH_PROMPT);
		await h.command("");
		assert.match(h.lastNotification().text, /Nothing to rewrite — pass the prompt/);
		assert.equal(h.requests.length, 0);
		assert.deepEqual(h.editorWrites, [], "the editor draft is not an input source");
	}
});

test("non-interactive modes reject rewrites before making a model call", async (t) => {
	const h = harness(t, { mode: "json", hasUI: false });
	await h.command(ROUGH_PROMPT);
	assert.equal(h.requests.length, 0);
	assert.match(h.errors[0] ?? "", /requires TUI or RPC mode/);
});

test("an already-clear prompt is reported and put back exactly as typed", async (t) => {
	const h = harness(t, { reply: (request) => request });
	await h.command(ROUGH_PROMPT);
	assert.deepEqual(h.editorWrites, [ROUGH_PROMPT]);
	assert.match(h.lastNotification().text, /already clear/);
});

test("rewrites report unavailability instead of failing silently", async (t) => {
	const noCreds = harness(t, { hasAuth: false });
	await noCreds.command(ROUGH_PROMPT);
	assert.match(noCreds.lastNotification().text, /Rewrite unavailable: no credentials/);
	assert.deepEqual(noCreds.editorWrites, [ROUGH_PROMPT], "the cleared draft is restored");

	const broken = harness(t, {
		streamResult: async () => {
			throw new Error("boom");
		},
	});
	await broken.command(ROUGH_PROMPT);
	assert.match(broken.lastNotification().text, /Rewrite unavailable: boom/);
	assert.equal(broken.statuses.get("prompt-rewriter"), undefined);
});

test("a hanging rewrite is abandoned at the timeout", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"], now: START });
	const h = harness(t, {
		env: { PI_REWRITE_TIMEOUT_MS: "1000" },
		streamResult: () => new Promise(() => undefined),
	});
	const pending = h.command(ROUGH_PROMPT);
	t.mock.timers.tick(2000);
	await pending;
	assert.match(h.lastNotification().text, /Rewrite unavailable: timed out/);
	assert.deepEqual(h.editorWrites, [ROUGH_PROMPT]);
});

for (const [terminal, escKey] of [
	["a legacy terminal", "\x1b"],
	["the Kitty keyboard protocol", "\x1b[27u"],
	["Kitty with event types", "\x1b[27;1:1u"],
	["xterm modifyOtherKeys", "\x1b[27;1;27~"],
] as const) {
	test(`Esc from ${terminal} cancels a running rewrite and restores the draft`, async (t) => {
		const h = harness(t, { mode: "tui", streamResult: () => new Promise(() => undefined) });
		const pending = h.command(ROUGH_PROMPT);
		await new Promise((resolve) => setImmediate(resolve));
		assert.match(h.statuses.get("prompt-rewriter") ?? "", /Esc to cancel/);
		assert.equal(h.press("a"), false, "other keys pass through");
		assert.equal(h.press("\x1b[27;1:3u"), false, "a key release is not a press");
		assert.equal(h.press(escKey), true);
		await pending;
		assert.match(h.lastNotification().text, /Rewrite cancelled/);
		assert.deepEqual(h.editorWrites, [ROUGH_PROMPT]);
		assert.equal(h.inputListeners, 0, "the Esc listener is removed");
		assert.equal(h.statuses.get("prompt-rewriter"), undefined);
	});
}

test("a second /rewrite while one is running is refused without losing its draft", async (t) => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const h = harness(t, {
		streamResult: async () => {
			await gate;
			return { stopReason: "stop", content: [{ type: "text", text: "Improve the auth flow." }] };
		},
	});
	t.mock.method(h.ctx.ui, "getEditorText", () => "");
	const first = h.command(ROUGH_PROMPT);
	await new Promise((resolve) => setImmediate(resolve));
	await h.command("second draft");
	assert.match(h.lastNotification().text, /already running/);
	assert.deepEqual(h.editorWrites, ["second draft"]);
	release!();
	await first;
	// RPC getEditorText cannot observe remote edits; the command generation still protects them.
	assert.equal(h.requests.length, 1);
	assert.deepEqual(h.editorWrites, ["second draft"]);
	assert.equal(h.getEditorText(), "second draft");
	assert.match(h.lastNotification().text, /editor changed.*\/rewrite last/);
	await h.command("last");
	assert.match(h.lastNotification().text, /Improve the auth flow\./);
});

test("a /rewrite Pi queued behind another does not replace the first result", async (t) => {
	// In the TUI Pi awaits a command, so a second /rewrite typed meanwhile runs
	// after the first one has filled the editor.
	const h = harness(t, {
		mode: "tui",
		reply: (request) => (request === "first draft" ? "First rewrite." : "Second rewrite."),
	});
	await h.command("first draft");
	assert.equal(h.getEditorText(), "First rewrite.");
	await h.command("second draft");
	assert.equal(h.getEditorText(), "First rewrite.", "the first result stays in the editor");
	assert.deepEqual(h.editorWrites, ["First rewrite."]);
	assert.match(h.lastNotification().text, /already has text.*\/rewrite last/);
	await h.command("last");
	assert.equal(h.editors.at(-1)?.title, "Prompt rewriter — last");
	assert.match(h.editors.at(-1)?.prefill ?? "", /second draft[\s\S]*Second rewrite\./);
});

test("a queued /rewrite does not overwrite text typed while the first one ran", async (t) => {
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let calls = 0;
	const h = harness(t, {
		mode: "tui",
		streamResult: async () => {
			calls += 1;
			if (calls === 1) await gate;
			return { stopReason: "stop", content: [{ type: "text", text: `Rewrite ${calls}.` }] };
		},
	});
	const first = h.command("first draft");
	h.setEditorText("my newer draft");
	release();
	await first;
	assert.equal(h.getEditorText(), "my newer draft");
	await h.command("second draft");
	assert.equal(h.getEditorText(), "my newer draft");
	assert.deepEqual(h.editorWrites, []);
});

test("a session replaced mid-rewrite cancels it and leaves the stale UI alone", async (t) => {
	let seen: AbortSignal | undefined;
	const h = harness(t, {
		mode: "tui",
		streamResult: () => new Promise(() => undefined),
	});
	t.mock.method(h.ctx.modelRegistry, "streamSimple", (_m: unknown, _c: unknown, o: never) => {
		seen = (o as { signal?: AbortSignal }).signal;
		return { result: () => new Promise(() => undefined) };
	});
	const pending = h.command(ROUGH_PROMPT);
	await new Promise((resolve) => setImmediate(resolve));
	await h.fire("session_shutdown", { type: "session_shutdown", reason: "new" });
	assert.equal(seen?.aborted, true, "the model call is cancelled");
	h.invalidate();
	await pending;
	assert.deepEqual(h.editorWrites, []);
	assert.deepEqual(h.errors, [], "no stale-context error is raised or logged");
	assert.equal(h.inputListeners, 0);
});

for (const result of ["rewritten", "unchanged", "failed", "cancelled", "timed out"] as const) {
	test(`a ${result} rewrite preserves text typed while it was running`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"], now: START });
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const h = harness(t, {
			mode: "tui",
			env: { PI_REWRITE_TIMEOUT_MS: "1000" },
			streamResult: async () => {
				await gate;
				if (result === "failed") throw new Error("provider failed");
				return {
					stopReason: "stop",
					content: [
						{
							type: "text",
							text: result === "unchanged" ? ROUGH_PROMPT : "Improve the auth flow.",
						},
					],
				};
			},
		});
		const pending = h.command(ROUGH_PROMPT);
		h.setEditorText("my newer draft");
		if (result === "cancelled") h.press("\x1b");
		else if (result === "timed out") t.mock.timers.tick(2000);
		else release();
		await pending;
		assert.equal(h.getEditorText(), "my newer draft");
		assert.deepEqual(h.editorWrites, []);
		assert.match(h.lastNotification().text, /editor changed.*\/rewrite last/);
		assert.equal(h.inputListeners, 0);
		assert.equal(h.statuses.get("prompt-rewriter"), undefined);
		release();
	});
}

test("the last rewrite retains the full text for recovery without replacing the editor", () => {
	const original = "make the auth flow better. ".repeat(30);
	const rewritten = "Improve the auth flow. ".repeat(30);
	const formatted = formatLastRewrite({ kind: "rewritten", original, text: rewritten, at: START });
	assert.ok(formatted.includes(original));
	assert.ok(formatted.includes(rewritten));
});

test("/rewrite help notifies instead of opening the editor", async (t) => {
	const tui = harness(t, { mode: "tui" });
	await tui.command("last");
	assert.equal(tui.editors.at(-1)!.title, "Prompt rewriter — last");
	assert.match(tui.editors.at(-1)!.prefill, /No prompt rewrite yet/);

	await tui.command("help");
	assert.equal(tui.editors.length, 1);
	assert.match(tui.lastNotification().text, /model: session model/);

	await tui.command(ROUGH_PROMPT);
	await tui.command("last");
	assert.match(tui.editors.at(-1)!.prefill, /Rewritten:/);

	const rpc = harness(t, { mode: "rpc" });
	await rpc.command("last");
	assert.deepEqual(rpc.editors, []);
	assert.match(rpc.lastNotification().text, /No prompt rewrite yet/);
	await rpc.command("help");
	assert.match(rpc.lastNotification().text, /model: session model/);
});

test("auto subcommands are treated as prompt text, not settings", async (t) => {
	const h = harness(t, { reply: () => "Handle the auto mode." });
	await h.command("auto off");
	assert.equal(h.requests.length, 1);
	assert.equal(extractRequestBlock(h.requests[0].userText), "auto off");
	assert.equal(h.prefSaves, 0);
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

test("settings commands persist only what the user set", async (t) => {
	const h = harness(t, { findModel: true });
	await h.command("context off");
	assert.deepEqual(h.savedPrefs(), { context: false });
	assert.match(h.lastNotification().text, /Rewrite context off/);

	await h.command("model openai/gpt-5.2");
	assert.deepEqual(h.savedPrefs(), { model: "openai/gpt-5.2", context: false });
	assert.match(h.lastNotification().text, /Rewrite model set to openai\/gpt-5.2/);

	await h.command("model reset");
	assert.deepEqual(h.savedPrefs(), { model: null, context: false });

	// Not a model reference: the words are a prompt, so nothing is saved.
	await h.command("model oops");
	assert.equal(h.prefSaves, 3);
	assert.equal(extractRequestBlock(h.requests.at(-1)?.userText ?? ""), "model oops");
});

test("an environment model is not frozen into the prefs file by another setting", async (t) => {
	const h = harness(t, { env: { PI_REWRITE_MODEL: "openai/gpt-5.2-mini" } });
	await h.command("context off");
	assert.deepEqual(h.savedPrefs(), { context: false });
	await h.command("help");
	assert.match(h.lastNotification().text, /model: openai\/gpt-5\.2-mini/);
});

test("a model whose provider id holds a slash is found and saved whole", async (t) => {
	const h = harness(t, {
		findModel: (provider, modelId) => provider === "llama/local" && modelId === "qwen",
		reply: () => "Better prompt.",
	});
	await h.command("model llama/local/qwen");
	assert.deepEqual(h.savedPrefs(), { model: "llama/local/qwen" });
	await h.command(ROUGH_PROMPT);
	assert.deepEqual(h.streamedModels.at(-1), { provider: "llama/local", id: "qwen" });
});

test("an unknown model is rejected before it can be saved", async (t) => {
	const h = harness(t, { findModel: false });
	await h.command("model ghost/model");
	assert.match(h.lastNotification().text, /Model ghost\/model not found/);
	assert.equal(h.prefSaves, 0);
});

test("a configured model is used for rewrites and reported by help", async (t) => {
	const h = harness(t, {
		env: { PI_REWRITE_MODEL: "openai/gpt-5.2-mini" },
		reply: () => "Better prompt.",
	});
	await h.command("help");
	assert.match(h.lastNotification().text, /model: openai\/gpt-5\.2-mini/);
	await h.command(ROUGH_PROMPT);
	assert.equal(h.requests.length, 1);
});

test("shutdown clears the transient status", async (t) => {
	const h = harness(t);
	await h.command(ROUGH_PROMPT);
	assert.equal(h.statuses.get("prompt-rewriter"), undefined);
	await h.fire("session_shutdown", { type: "session_shutdown" });
	assert.equal(h.statuses.get("prompt-rewriter"), undefined);
});

// ---------------------------------------------------------------------------
// Model call
// ---------------------------------------------------------------------------

test("rewrites stream through the model registry with a sized output cap", async (t) => {
	const h = harness(t, { reply: () => "Streamed." });
	await h.command(ROUGH_PROMPT);
	assert.deepEqual(h.editorWrites, ["Streamed."]);
	assert.deepEqual(h.streamedModels, [{ provider: "anthropic", id: "claude-sonnet-4-5" }]);
	assert.equal(h.requests[0].options.reasoning, "minimal");
	assert.equal(h.requests[0].options.maxTokens, rewriteMaxTokens(ROUGH_PROMPT.length, "minimal"));
});

for (const value of ["off", "default"]) {
	test(`PI_REWRITE_THINKING=${value} turns thinking off`, async (t) => {
		const h = harness(t, { env: { PI_REWRITE_THINKING: value }, reply: () => "Better prompt." });
		await h.command(ROUGH_PROMPT);
		assert.equal(h.requests[0].options.reasoning, undefined);
		assert.equal(h.requests[0].options.maxTokens, rewriteMaxTokens(ROUGH_PROMPT.length, "off"));
		await h.command("help");
		assert.match(h.lastNotification().text, /thinking: off/);
	});
}

test("conversation context is only sent when it is enabled", async (t) => {
	const branch = [
		{
			type: "message",
			message: { role: "user", content: [{ type: "text", text: "the parser is broken" }] },
		},
		{
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "which parser?" }] },
		},
	];
	const withContext = harness(t, { branch });
	await withContext.command("that one, obviously");
	assert.match(withContext.requests[0].userText, /<recent_conversation>/);
	assert.match(withContext.requests[0].userText, /which parser\?/);

	const withoutContext = harness(t, { branch, env: { PI_REWRITE_CONTEXT: "off" } });
	await withoutContext.command("that one, obviously");
	assert.doesNotMatch(withoutContext.requests[0].userText, /<recent_conversation>/);
});
