import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CoreFailure, DeferredCores } from "./deferred-extension.ts";

/**
 * Pi builds a fresh runtime, and calls this factory again, for every session
 * (start, /new, /resume, fork, /reload), and session_start fires once per
 * runtime, so the cores load once per factory call with nothing to cache.
 */
export default function registerStartupEntries(pi: ExtensionAPI): void {
	pi.on("session_start", async (event, ctx) => {
		let loaded: DeferredCores;
		try {
			const { registerDeferredCores } = await import("./deferred-extension.ts");
			loaded = await registerDeferredCores(pi);
		} catch (error) {
			report(ctx, "[pi-extensions] failed to load extensions", error);
			return;
		}
		for (const failure of loaded.failures) reportFailure(ctx, failure);
		for (const { name, handler } of loaded.sessionStarts) {
			try {
				await handler(event, ctx);
			} catch (error) {
				report(ctx, `[pi-extensions] ${name} failed on session start`, error);
			}
		}
	});
}

function reportFailure(ctx: ExtensionContext, failure: CoreFailure): void {
	const verb = failure.stage === "load" ? "load" : "start";
	report(ctx, `[pi-extensions] ${failure.name} failed to ${verb}`, failure.error);
}

/**
 * Pi does not capture stderr, so a raw console write lands over the TUI; show
 * the error where the user sees it and keep stderr for headless modes.
 */
export function report(
	ctx: Pick<ExtensionContext, "hasUI" | "ui">,
	message: string,
	error: unknown,
): void {
	const detail = error instanceof Error ? error.message : String(error);
	if (ctx.hasUI) {
		try {
			ctx.ui.notify(`${message}: ${detail}`, "error");
			return;
		} catch {
			// Fall through to stderr when the UI is gone.
		}
	}
	console.error(`${message}:`, error);
}
