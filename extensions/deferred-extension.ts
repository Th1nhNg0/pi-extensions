import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;
type CoreModule = { default: (pi: ExtensionAPI) => void | Promise<void> };
type EventRegistrar = (event: string, handler: EventHandler) => () => void;
type CommandOptions = Parameters<ExtensionAPI["registerCommand"]>[1];
/** One loader per core, so a core that fails to import cannot take the others down. */
export type CoreLoader = { name: string; load: () => Promise<CoreModule> };

const DEFAULT_CORES: readonly CoreLoader[] = [
	{ name: "subscription-usage", load: () => import("./subscription-usage.ts") },
	{ name: "discord-presence", load: () => import("./discord-presence.ts") },
	{ name: "live-throughput-status", load: () => import("./live-throughput-status.ts") },
	{ name: "prompt-rewriter", load: () => import("./prompt-rewriter.ts") },
];

/** A core that could not be imported or registered. */
export interface CoreFailure {
	name: string;
	stage: "load" | "register";
	error: unknown;
}

/** A session_start handler and the core that registered it. */
export interface CoreSessionStart {
	name: string;
	handler: EventHandler;
}

export interface DeferredCores {
	/** Every surviving core's session_start handlers, in registration order. */
	sessionStarts: CoreSessionStart[];
	failures: CoreFailure[];
}

/**
 * Load and register every core, isolating failures: a core whose import or
 * registration throws is skipped while the remaining cores keep working. Pi
 * cannot unregister what a core registered before it threw, so every event
 * handler and command it registers goes through a guard that turns it into a
 * no-op once the core has failed; its session_start handlers are dropped.
 */
export async function registerDeferredCores(
	pi: ExtensionAPI,
	cores: readonly CoreLoader[] = DEFAULT_CORES,
): Promise<DeferredCores> {
	const registerEvent = pi.on.bind(pi) as unknown as EventRegistrar;
	const sessionStarts: CoreSessionStart[] = [];
	const failures: CoreFailure[] = [];
	// Import in parallel, register in declaration order.
	const loaded = await Promise.allSettled(cores.map((core) => core.load()));

	for (const [index, result] of loaded.entries()) {
		const name = cores[index].name;
		if (result.status === "rejected") {
			failures.push({ name, stage: "load", error: result.reason });
			continue;
		}
		let failed = false;
		const coreStarts: EventHandler[] = [];
		const deferredPi = new Proxy(pi, {
			get(target, property) {
				if (property === "on") {
					return (event: string, handler: EventHandler): (() => void) => {
						if (event === "session_start") {
							let active = true;
							coreStarts.push((event, ctx) => (active ? handler(event, ctx) : undefined));
							return () => {
								active = false;
							};
						}
						return registerEvent(event, (event, ctx) => (failed ? undefined : handler(event, ctx)));
					};
				}
				if (property === "registerCommand") {
					return (command: string, options: CommandOptions): void => {
						target.registerCommand(command, {
							...options,
							handler: async (args, ctx) => {
								if (failed) {
									ctx.ui.notify(`/${command} is unavailable: ${name} failed to start.`, "error");
									return;
								}
								await options.handler(args, ctx);
							},
						});
					};
				}
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as ExtensionAPI;
		try {
			await result.value.default(deferredPi);
			sessionStarts.push(...coreStarts.map((handler) => ({ name, handler })));
		} catch (error) {
			failed = true;
			failures.push({ name, stage: "register", error });
		}
	}
	return { sessionStarts, failures };
}
