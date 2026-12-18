import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerDeferredCores } from "../extensions/deferred-extension.ts";
import registerStartupEntries, { report } from "../extensions/startup-entry.ts";

test("deferred cores preserve registration order and replay every session_start handler", async () => {
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const pi = {
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	} as unknown as ExtensionAPI;
	const calls: string[] = [];
	let loads = 0;

	const { sessionStarts, failures } = await registerDeferredCores(pi, [
		{
			name: "core",
			load: async () => {
				loads += 1;
				return {
					default: (deferredPi) => {
						const events = deferredPi as unknown as {
							on(event: string, handler: () => void): void;
						};
						events.on("session_start", () => calls.push("first"));
						events.on("session_start", () => calls.push("second"));
						events.on("agent_start", () => calls.push("forwarded"));
					},
				};
			},
		},
	]);

	assert.equal(loads, 1);
	assert.deepEqual(failures, []);
	assert.deepEqual(
		sessionStarts.map((start) => start.name),
		["core", "core"],
	);
	assert.equal(handlers.get("agent_start")?.length, 1);
	const ctx = {} as ExtensionContext;
	for (const { handler } of sessionStarts) await handler({ type: "session_start" }, ctx);
	assert.deepEqual(calls, ["first", "second"]);

	for (const { handler } of sessionStarts) await handler({ type: "session_start" }, ctx);
	assert.equal(loads, 1);
	assert.deepEqual(calls, ["first", "second", "first", "second"]);
});

test("startup entry registers no core work before session_start", () => {
	const events: string[] = [];
	let commands = 0;
	const pi = {
		on(event: string) {
			events.push(event);
		},
		registerCommand() {
			commands += 1;
		},
	} as unknown as ExtensionAPI;

	registerStartupEntries(pi);

	assert.deepEqual(events, ["session_start"]);
	assert.equal(commands, 0);
});

test("a core that fails to load or register does not disable the others", async () => {
	const pi = { on() {} } as unknown as ExtensionAPI;
	const calls: string[] = [];
	const healthy = (label: string) => ({
		default: (deferredPi: ExtensionAPI) => {
			(deferredPi as unknown as { on(event: string, handler: () => void): void }).on(
				"session_start",
				() => calls.push(label),
			);
		},
	});

	const { sessionStarts, failures } = await registerDeferredCores(pi, [
		{ name: "before", load: async () => healthy("before") },
		{
			name: "broken-import",
			load: async () => {
				throw new Error("missing dependency");
			},
		},
		{
			name: "broken-register",
			load: async () => ({
				default: (deferredPi: ExtensionAPI) => {
					(deferredPi as unknown as { on(event: string, handler: () => void): void }).on(
						"session_start",
						() => calls.push("broken-register"),
					);
					throw new Error("register failed");
				},
			}),
		},
		{ name: "after", load: async () => healthy("after") },
	]);

	for (const { handler } of sessionStarts)
		await handler({ type: "session_start" }, {} as ExtensionContext);
	assert.deepEqual(calls, ["before", "after"]);
	assert.deepEqual(
		failures.map((failure) => [failure.name, failure.stage, (failure.error as Error).message]),
		[
			["broken-import", "load", "missing dependency"],
			["broken-register", "register", "register failed"],
		],
	);
});

test("a core that throws while registering leaves no live handlers or commands", async () => {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const commands = new Map<
		string,
		{ handler(args: string, ctx: ExtensionContext): Promise<void> }
	>();
	const pi = {
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			handlers.set(event, handler);
			return () => {};
		},
		registerCommand(
			name: string,
			options: { handler(args: string, ctx: ExtensionContext): Promise<void> },
		) {
			commands.set(name, options);
		},
	} as unknown as ExtensionAPI;
	const calls: string[] = [];
	const notices: string[] = [];

	const { failures } = await registerDeferredCores(pi, [
		{
			name: "half",
			load: async () => ({
				default: (api: ExtensionAPI) => {
					api.on("agent_start", () => {
						calls.push("agent");
					});
					api.registerCommand("half", {
						description: "half-registered",
						handler: async () => {
							calls.push("command");
						},
					});
					throw new Error("boom");
				},
			}),
		},
		{
			name: "whole",
			load: async () => ({
				default: (api: ExtensionAPI) => {
					api.registerCommand("whole", {
						handler: async (args) => {
							calls.push(`whole ${args}`);
						},
					});
				},
			}),
		},
	]);

	assert.deepEqual(
		failures.map((failure) => failure.name),
		["half"],
	);
	const ctx = {
		ui: { notify: (message: string) => notices.push(message) },
	} as unknown as ExtensionContext;
	await handlers.get("agent_start")?.({}, ctx);
	await commands.get("half")?.handler("", ctx);
	await commands.get("whole")?.handler("go", ctx);
	assert.deepEqual(calls, ["whole go"]);
	assert.deepEqual(notices, ["/half is unavailable: half failed to start."]);
});

test("core errors go to the UI when there is one, else to stderr", () => {
	const notices: Array<[string, string | undefined]> = [];
	const withUI = {
		hasUI: true,
		ui: { notify: (message: string, type?: string) => notices.push([message, type]) },
	} as unknown as ExtensionContext;
	report(withUI, "[pi-extensions] core failed to start", new Error("boom"));
	assert.deepEqual(notices, [["[pi-extensions] core failed to start: boom", "error"]]);

	const original = console.error;
	const logged: unknown[][] = [];
	console.error = (...args: unknown[]) => {
		logged.push(args);
	};
	try {
		report({ hasUI: false } as unknown as ExtensionContext, "[pi-extensions] headless", "bad");
	} finally {
		console.error = original;
	}
	assert.deepEqual(logged, [["[pi-extensions] headless:", "bad"]]);
});

test("deferred cores preserve ordinary and session_start unsubscribe functions", async () => {
	const handlers = new Map<string, Set<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const pi = {
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? new Set();
			list.add(handler);
			handlers.set(event, list);
			return () => {
				list.delete(handler);
			};
		},
	} as unknown as ExtensionAPI;
	const calls: string[] = [];
	let unsubscribeStart: () => void = () => {};
	const { sessionStarts: starts, failures } = await registerDeferredCores(pi, [
		{
			name: "disposable",
			load: async () => ({
				default: (api: ExtensionAPI) => {
					const unsubscribe = api.on("agent_start", () => {
						calls.push("agent");
					});
					assert.equal(typeof unsubscribe, "function");
					unsubscribe();
					unsubscribe();
					const cancelBeforeReplay = api.on("session_start", () => {
						calls.push("cancelled");
					});
					assert.equal(typeof cancelBeforeReplay, "function");
					cancelBeforeReplay();
					cancelBeforeReplay();
					unsubscribeStart = api.on("session_start", () => {
						calls.push("start");
					});
				},
			}),
		},
	]);
	assert.deepEqual(failures, []);
	assert.equal(handlers.get("agent_start")?.size, 0);
	for (const { handler } of starts) await handler({}, {} as ExtensionContext);
	assert.deepEqual(calls, ["start"]);
	unsubscribeStart();
	unsubscribeStart();
	for (const { handler } of starts) await handler({}, {} as ExtensionContext);
	assert.deepEqual(calls, ["start"]);
});
