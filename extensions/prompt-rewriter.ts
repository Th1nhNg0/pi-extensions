/**
 * Prompt rewriter extension.
 *
 * Rewrites a rough prompt into a precise one *before* it reaches the agent, so
 * the improved prompt is simply the one you send: no extra turn, no injected
 * "here is your rewritten prompt" message, and no rewriting chatter in the
 * conversation.
 *
 * Flows:
 *    - `/rewrite <prompt>` rewrites the given text and loads it into the editor,
 *      so you can review or edit it before pressing Enter.
 *    - `/rewrite last` shows the previous rewrite, or why it was unavailable.
 *
 * Commands:
 *   /rewrite <prompt>                  rewrite the given text
 *   /rewrite model [<provider/id>|reset]  choose the rewrite model
 *   /rewrite context [on|off]          include recent conversation context
 *   /rewrite last                      show the last rewrite
 *   /rewrite help                      show help and current settings
 *   /rewrite                           open the settings menu in the TUI
 *
 * Optional environment settings:
 *   PI_REWRITE_MODEL=provider/id       seed the rewrite model (default: session model)
 *   PI_REWRITE_CONTEXT=on|off          seed context handling (default: on)
 *   PI_REWRITE_THINKING=<level>        off|minimal|low|medium|high|xhigh|max
 *   PI_REWRITE_TIMEOUT_MS=<ms>         rewrite timeout (default: 15000)
 *
 * Saved model/context preferences take precedence over environment values, and
 * only settings changed with /rewrite are saved. Files use PI_CODING_AGENT_DIR
 * when set, otherwise ~/.pi/agent.
 */

import { randomUUID } from "node:crypto";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	agentFilePath,
	argumentCompletions,
	commandHelp,
	loadPrefs,
	parseOnOff,
	parseSubcommand,
	savePrefs,
	showHelp,
	showText,
	type CommandSpec,
} from "./shared/command-kit.ts";
import { asRecord } from "./shared/record-guards.ts";
import { menuSupported, showExtensionMenu } from "./shared/settings-menu.ts";

const PREFS_FILE = "prompt-rewriter-prefs.json";
const STATUS_KEY = "prompt-rewriter";

/** One table drives help, completions, and unknown-subcommand usage. */
const REWRITE_SPECS: readonly CommandSpec[] = [
	{
		name: "",
		hint: "<prompt>",
		description: "rewrite the prompt and load the result into the editor",
	},
	{
		name: "model",
		hint: "<provider/id>|reset",
		description: "rewrite model (default: session model)",
	},
	{
		name: "context",
		values: ["on", "off"],
		description: "include a short recent-conversation excerpt",
	},
	{ name: "last", description: "show the last rewrite" },
	{ name: "help", description: "show this help" },
];
const DEFAULT_TIMEOUT_MS = 15_000;
const CONTEXT_MESSAGES = 3;
const CONTEXT_CHARS_PER_MESSAGE = 600;

/** The meta-prompt. Keep the rewrite cheap, faithful, and commentary-free. */
export const REWRITER_SYSTEM_PROMPT = `You rewrite a developer's rough request into a precise prompt for a coding agent that will act on it.

You are a rewriter, not an assistant:
- Do not answer, execute, explain, or comment on the request. Do not describe what you changed.
- Output only the rewritten prompt. No preamble, no labels, no quotes, no wrapping code fence.
- Never ask the user a question; the coding agent can ask if it needs to.
- If the request is already clear, return it nearly unchanged. A small edit is a valid answer.

Preserve faithfully:
- The author's intent, scope, and language.
- Every stated constraint, preference, prohibition, and reason to avoid something.
- Verbatim tokens: file paths, identifiers, commands, flags, URLs, numbers, error text, and all code, fences, and indentation.
- Never invent files, technologies, versions, requirements, or facts the author did not state or clearly imply.

Make it actionable:
- Lead with the concrete goal, in the imperative.
- Keep the place to change when the author named one.
- Keep or add the observable result the work must produce (behavior, test, build).
- Split unrelated asks into a short ordered list; drop repetition and pleasantries.
- Do not add conditions, policies, or alternatives the author did not ask for (no "ask me first", no extra options to choose from).

Length: keep it close to the original, never more than about twice as long.`;

/** Thinking levels accepted by the provider-neutral stream options. */
type RewriteThinking = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface RewritePrefs {
	/** Rewrite model as `provider/modelId`, or null for the session model. */
	model: string | null;
	/** Include a short recent-conversation excerpt to resolve references. */
	context: boolean;
}

const DEFAULT_PREFS: RewritePrefs = {
	model: null,
	context: true,
};

const REWRITE_THINKING_LEVELS: readonly RewriteThinking[] = [
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

/**
 * Tokens a thinking level may spend before the answer. Some APIs count
 * reasoning against the same output cap as the answer, so the cap leaves room
 * for it; the values follow pi-ai's default thinking budgets.
 */
const THINKING_ALLOWANCE: Record<RewriteThinking, number> = {
	minimal: 1024,
	low: 2048,
	medium: 8192,
	high: 16384,
	xhigh: 16384,
	max: 16384,
};

export interface RewriteEnv {
	model?: string;
	context?: boolean;
	/** "off" sends no reasoning option, which turns thinking off where the model allows it. */
	thinking?: RewriteThinking | "off";
	timeoutMs?: number;
}

type EnvRecord = Record<string, string | undefined>;

export function normalizeThinking(value: unknown): RewriteThinking | "off" | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const normalized = value.trim().toLowerCase();
	// "default" is the old name of this setting; it always meant no thinking.
	if (normalized === "off" || normalized === "none" || normalized === "default") {
		return "off";
	}
	return (REWRITE_THINKING_LEVELS as readonly string[]).includes(normalized)
		? (normalized as RewriteThinking)
		: undefined;
}

export function normalizeTimeout(value: unknown): number | undefined {
	const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return undefined;
	}
	return Math.min(120_000, Math.max(1_000, Math.trunc(parsed)));
}

function normalizeModelRef(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return parseModelRef(trimmed) ? trimmed : undefined;
}

/** Read optional environment defaults and launch-specific tuning. */
export function readEnv(env: EnvRecord): RewriteEnv {
	return {
		model: normalizeModelRef(env.PI_REWRITE_MODEL),
		context: env.PI_REWRITE_CONTEXT === undefined ? undefined : parseOnOff(env.PI_REWRITE_CONTEXT),
		thinking: normalizeThinking(env.PI_REWRITE_THINKING) ?? "minimal",
		timeoutMs: normalizeTimeout(env.PI_REWRITE_TIMEOUT_MS),
	};
}

/** The settings a prefs file really holds: only valid values the user saved. */
export function storedPrefs(fileValue: unknown): Partial<RewritePrefs> {
	const record = asRecord(fileValue);
	const stored: Partial<RewritePrefs> = {};
	if (record && Object.hasOwn(record, "model")) {
		const model = record.model === null ? null : normalizeModelRef(record.model);
		if (model !== undefined) stored.model = model;
	}
	if (typeof record?.context === "boolean") stored.context = record.context;
	return stored;
}

/** Stored settings win; environment values seed settings that have not been saved. */
export function resolvePrefs(fileValue: unknown, env: RewriteEnv): RewritePrefs {
	const stored = storedPrefs(fileValue);
	return {
		model: stored.model !== undefined ? stored.model : (env.model ?? DEFAULT_PREFS.model),
		context: stored.context ?? env.context ?? DEFAULT_PREFS.context,
	};
}

export interface ModelRef {
	provider: string;
	modelId: string;
}

/** The first `provider/id` split of a reference, or undefined when it has none. */
export function parseModelRef(value: string): ModelRef | undefined {
	return modelRefCandidates(value)[0];
}

/**
 * Every `provider/id` split of a reference, first slash first. Provider ids may
 * contain slashes (URL-based local providers) and so may model ids
 * (`openrouter/anthropic/claude`), so only the registry can tell which is meant.
 */
export function modelRefCandidates(value: string): ModelRef[] {
	const trimmed = value.trim();
	const candidates: ModelRef[] = [];
	for (let index = trimmed.indexOf("/"); index !== -1; index = trimmed.indexOf("/", index + 1)) {
		if (index > 0 && index < trimmed.length - 1) {
			candidates.push({ provider: trimmed.slice(0, index), modelId: trimmed.slice(index + 1) });
		}
	}
	return candidates;
}

type ModelLike = NonNullable<ExtensionContext["model"]>;

/** The model a `provider/id` reference names, trying each possible split. */
function findModel(ctx: ExtensionContext, reference: string): ModelLike | undefined {
	for (const ref of modelRefCandidates(reference)) {
		const found = ctx.modelRegistry.find(ref.provider, ref.modelId);
		if (found) return found;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Output validation
// ---------------------------------------------------------------------------

/** `~/x`, `./x`, `../x`, or two or more slash-joined segments with an optional leading `/`. */
const PATH_PATTERN =
	/(?<![\w.@~/-])(?:(?:~|\.{1,2})\/[\w.@-]+(?:\/[\w.@-]+)*|\/?[\w.@-]+(?:\/[\w.@-]+)+)\/?/g;
const FLAG_PATTERN = /(?:^|\s)(--?[A-Za-z][\w-]*)/g;
const ENV_PATTERN = /\$\{?[A-Z_][A-Z0-9_]*\}?/g;
const SNAKE_PATTERN = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;
const CAMEL_PATTERN = /\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*\b/g;
const PASCAL_PATTERN = /\b[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+\b/g;
const FILENAME_PATTERN =
	/\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|mts|py|go|rs|java|rb|json|ya?ml|toml|md|css|html|sh|sql)\b/g;
const CONSTANT_PATTERN = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
const BACKTICK_PATTERN = /`([^`\n]+)`/g;
/** Quotes, brackets and backticks end a URL; trailing sentence punctuation is cut below. */
const URL_PATTERN = /https?:\/\/[^\s<>"'`)\]}]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;
const FENCE_PATTERN = /```/g;

/** A rewrite may grow to this many times the original (or 400 characters). */
const MAX_GROWTH_RATIO = 3;
const MIN_GROWTH_ALLOWANCE = 400;
/** A long original may not shrink below this share of its length. */
const MIN_SHRINK_RATIO = 0.34;

function matchAll(pattern: RegExp, text: string): string[] {
	const matches: string[] = [];
	for (const match of text.matchAll(pattern)) {
		const value = (match[1] ?? match[0]).trim();
		if (value.length >= 2) {
			matches.push(value);
		}
	}
	return matches;
}

/** URLs without the sentence punctuation that follows them ("…/issues/12."). */
function urlTokens(text: string): string[] {
	return matchAll(URL_PATTERN, text)
		.map((url) => url.replace(TRAILING_PUNCTUATION, ""))
		.filter((url) => url.length > "https://".length);
}

/**
 * Whether a slash-joined word names a path rather than a pair of words.
 * "read/write", "client/server" and "12/25" are prose; "src/a.ts", "./x",
 * "~/notes", "@scope/pkg", "v1/users" and "a/b/c" are paths.
 */
function isPathLike(token: string): boolean {
	if (/^(?:~|\.{1,2})?\//.test(token)) {
		return true;
	}
	const segments = token.split("/");
	if (segments.length >= 3) {
		return true;
	}
	return segments.some(
		(segment) => /[._@-]/.test(segment) || (/\d/.test(segment) && /[A-Za-z]/.test(segment)),
	);
}

function pathTokens(text: string): string[] {
	return matchAll(PATH_PATTERN, text)
		.map((path) => path.replace(TRAILING_PUNCTUATION, "").replace(/\/$/, ""))
		.filter((path) => path.includes("/") && isPathLike(path));
}

/** Tokens a rewrite must carry over verbatim. */
export function protectedTokens(text: string): string[] {
	const tokens = [
		...urlTokens(text),
		...matchAll(BACKTICK_PATTERN, text),
		...pathTokens(text),
		...matchAll(FILENAME_PATTERN, text),
		...matchAll(FLAG_PATTERN, text),
		...matchAll(ENV_PATTERN, text),
		...matchAll(SNAKE_PATTERN, text),
		...matchAll(CAMEL_PATTERN, text),
		...matchAll(PASCAL_PATTERN, text),
		...matchAll(CONSTANT_PATTERN, text),
	];
	const unique = [...new Set(tokens)];
	// Drop nested tokens ("a.ts" inside "src/a.ts") so reports name the longest form.
	return unique.filter(
		(token) => !unique.some((other) => other !== token && other.includes(token)),
	);
}

export function missingProtectedTokens(original: string, candidate: string): string[] {
	return protectedTokens(original).filter((token) => !candidate.includes(token));
}

function countFences(text: string): number {
	return (text.match(FENCE_PATTERN) ?? []).length;
}

function stripWrappingFence(text: string): string {
	const match = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(text);
	if (!match) {
		return text;
	}
	const inner = match[1] ?? "";
	return inner.includes("```") ? text : inner;
}

/** The request is sent inside `<request>` tags; a model sometimes echoes them. */
function stripRequestWrapper(text: string): string {
	const match = /^<request>\s*([\s\S]*?)\s*<\/request>$/.exec(text);
	const inner = match?.[1];
	return inner !== undefined && !inner.includes("<request>") ? inner : text;
}

const QUOTE_PAIRS: Readonly<Record<string, string>> = {
	'"': '"',
	"'": "'",
	"\u201c": "\u201d",
	"\u2018": "\u2019",
	"\u00ab": "\u00bb",
	"\u300c": "\u300d",
};

/** Output wrapped as one quotation; quotes inside it mean it is not a wrapper. */
function stripWrappingQuotes(text: string): string {
	const open = text[0] ?? "";
	const close = QUOTE_PAIRS[open];
	if (close === undefined || text.length < 3 || !text.endsWith(close)) {
		return text;
	}
	const inner = text.slice(1, -1);
	return inner.includes(open) || inner.includes(close) ? text : inner.trim();
}

const LABEL_WORDS = "(?:rewritten|improved|enhanced|revised|clarified|updated)";
const BOLD = "(?:\\*\\*|__)?";
/** `Rewritten prompt:`, `**Rewritten prompt:**` or `## Improved version —` before the text. */
const LEADING_LABEL = new RegExp(
	`^(?:#{1,6}\\s*)?${BOLD}${LABEL_WORDS}\\s*(?:prompt|request|version)?\\s*${BOLD}\\s*[:\\-\\u2013\\u2014]\\s*${BOLD}\\s*`,
	"i",
);
/** A line that is only a label, such as a `## Rewritten Prompt` heading. */
const LABEL_LINE = new RegExp(
	`^(?:#{1,6}\\s*)?${BOLD}${LABEL_WORDS}\\s+(?:prompt|request|version)\\s*${BOLD}\\s*:?\\s*${BOLD}$`,
	"i",
);
const LEADING_SENTENCE =
	/^(?:sure[,!.]?\s*)?here(?:'s| is) the (?:rewritten|improved|enhanced|revised) (?:prompt|request|version)\b[^\n]*:\s*/i;

function firstLineOf(text: string): string {
	const end = text.indexOf("\n");
	return end === -1 ? text : text.slice(0, end);
}

function startsWithLabel(text: string): boolean {
	const line = firstLineOf(text);
	return LEADING_LABEL.test(line) || LABEL_LINE.test(line);
}

function stripLeadingLabel(text: string): string {
	const withoutSentence = text.replace(LEADING_SENTENCE, "");
	const firstLineEnd = withoutSentence.indexOf("\n");
	const firstLine = firstLineOf(withoutSentence);
	const rest = firstLineEnd === -1 ? "" : withoutSentence.slice(firstLineEnd);
	if (firstLine.length > 80) {
		return withoutSentence;
	}
	if (LABEL_LINE.test(firstLine) && rest.trim().length > 0) {
		return rest;
	}
	if (!LEADING_LABEL.test(firstLine)) {
		return withoutSentence;
	}
	return firstLine.replace(LEADING_LABEL, "") + rest;
}

const ASSISTANT_VOICE =
	/^(?:sure|certainly|of course|no problem|got it|understood|here(?:'s| is)|i(?:'ll| will| can| have| would)|let me)\b/i;

export type SanitizeOutcome =
	{ ok: true; text: string; changed: boolean } | { ok: false; reason: string };

/** The longest rewrite the sanitizer accepts for an original of this length. */
function maxRewriteChars(sourceLength: number): number {
	return Math.max(MIN_GROWTH_ALLOWANCE, sourceLength * MAX_GROWTH_RATIO);
}

/**
 * Remove the wrappers a model puts around its answer: echoed request tags, a
 * code fence, a label and quotation marks. A wrapper the original itself has
 * (a prompt that is one fenced block, say) is part of the prompt and stays.
 */
function stripWrappers(source: string, raw: string): string {
	const steps: Array<(text: string) => string> = [];
	if (!source.includes("<request>")) steps.push(stripRequestWrapper);
	if (stripWrappingFence(source) === source) steps.push(stripWrappingFence);
	if (!startsWithLabel(source) && !LEADING_SENTENCE.test(source)) steps.push(stripLeadingLabel);
	if (stripWrappingQuotes(source) === source) steps.push(stripWrappingQuotes);
	// Wrappers nest ("Rewritten prompt:" over a fence), so peel until none is left.
	let text = raw;
	for (let round = 0; round < 4; round += 1) {
		const before = text;
		for (const step of steps) text = step(text).trim();
		if (text === before) break;
	}
	return text;
}

/**
 * Validate model output before it replaces the user's prompt.
 *
 * Rejecting is always safe: the caller falls back to the original text.
 */
export function sanitizeRewrite(original: string, raw: string): SanitizeOutcome {
	const source = original.replace(/\r\n?/g, "\n").trim();
	let text = raw.replace(/\r\n?/g, "\n").trim();
	if (text.length === 0) {
		return { ok: false, reason: "empty output" };
	}
	text = stripWrappers(source, text);
	if (text.length === 0) {
		return { ok: false, reason: "empty output" };
	}
	if (countFences(text) !== countFences(source)) {
		return { ok: false, reason: "code fences do not match" };
	}
	const missing = missingProtectedTokens(source, text);
	if (missing.length > 0) {
		return { ok: false, reason: `dropped ${missing.slice(0, 3).join(", ")}` };
	}
	if (text.length > maxRewriteChars(source.length)) {
		return { ok: false, reason: "grew too much" };
	}
	if (source.length >= 160 && text.length < source.length * MIN_SHRINK_RATIO) {
		return { ok: false, reason: "lost content" };
	}
	if (ASSISTANT_VOICE.test(text) && !ASSISTANT_VOICE.test(source)) {
		return { ok: false, reason: "answered instead of rewriting" };
	}
	return { ok: true, text, changed: text !== source };
}

// ---------------------------------------------------------------------------
// Request building
// ---------------------------------------------------------------------------

export interface ContextExcerptOptions {
	maxMessages?: number;
	maxCharsPerMessage?: number;
}

function messageText(message: unknown): string | undefined {
	const record = asRecord(message);
	if (!record) {
		return undefined;
	}
	const content = record.content;
	if (typeof content === "string") {
		return content.trim() || undefined;
	}
	if (!Array.isArray(content)) {
		return undefined;
	}
	const parts: string[] = [];
	for (const part of content) {
		const block = asRecord(part);
		if (block?.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	const text = parts.join("\n").trim();
	return text.length > 0 ? text : undefined;
}

function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) {
		return text;
	}
	return `${text.slice(0, maxChars).trimEnd()}…`;
}

/** A short tail of the conversation, used only to resolve references like "it". */
export function excerptRecentContext(
	entries: readonly unknown[],
	options: ContextExcerptOptions = {},
): string | undefined {
	const maxMessages = options.maxMessages ?? CONTEXT_MESSAGES;
	const maxChars = options.maxCharsPerMessage ?? CONTEXT_CHARS_PER_MESSAGE;
	const lines: string[] = [];
	for (let index = entries.length - 1; index >= 0 && lines.length < maxMessages; index -= 1) {
		const entry = asRecord(entries[index]);
		if (entry?.type !== "message") {
			continue;
		}
		const message = asRecord(entry.message);
		const role = message?.role;
		if (role !== "user" && role !== "assistant") {
			continue;
		}
		const text = messageText(message);
		if (!text) {
			continue;
		}
		const label = role === "user" ? "User" : "Assistant";
		lines.push(`${label}: ${truncate(text, maxChars)}`);
	}
	if (lines.length === 0) {
		return undefined;
	}
	return lines.reverse().join("\n\n");
}

export interface UserContentOptions {
	context?: string;
}

export function buildUserContent(original: string, options: UserContentOptions = {}): string {
	const blocks: string[] = [];
	if (options.context) {
		blocks.push(
			[
				"<recent_conversation>",
				options.context,
				"</recent_conversation>",
				"The excerpt is context only: use it to resolve references in the request. Do not rewrite it.",
			].join("\n"),
		);
	}
	blocks.push(["<request>", original.replace(/\r\n?/g, "\n").trim(), "</request>"].join("\n"));
	return blocks.join("\n\n");
}

// ---------------------------------------------------------------------------
// Rewrite call
// ---------------------------------------------------------------------------

export type RewriteStatus = "rewritten" | "unchanged" | "unavailable";

export interface RewriteOutcome {
	status: RewriteStatus;
	/** Original text whenever the rewrite did not happen. */
	text: string;
	/** Why the rewrite was unavailable, when it was. */
	reason?: string;
}

type ModelRegistry = ExtensionContext["modelRegistry"];
type StreamContext = Parameters<ModelRegistry["streamSimple"]>[1];
type StreamOptions = NonNullable<Parameters<ModelRegistry["streamSimple"]>[2]>;
type AssistantReply = Awaited<ReturnType<ReturnType<ModelRegistry["streamSimple"]>["result"]>>;

interface ResolvedModel {
	model?: ModelLike;
	error?: string;
}

function resolveRewriteModel(ctx: ExtensionContext, prefs: RewritePrefs): ResolvedModel {
	if (prefs.model) {
		if (!parseModelRef(prefs.model)) {
			return { error: `invalid model "${prefs.model}" (expected provider/model)` };
		}
		const found = findModel(ctx, prefs.model);
		if (!found) {
			return { error: `model ${prefs.model} not found` };
		}
		if (!ctx.modelRegistry.hasConfiguredAuth(found)) {
			return { error: `no credentials for ${prefs.model}` };
		}
		return { model: found };
	}
	const model = ctx.model;
	if (!model) {
		return { error: "no model selected" };
	}
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
		return { error: `no credentials for ${model.provider}/${model.id}` };
	}
	return { model };
}

interface RewriteOptions {
	ctx: ExtensionContext;
	prefs: RewritePrefs;
	text: string;
	context?: string | undefined;
	thinking?: RewriteThinking | "off" | undefined;
	timeoutMs?: number;
	/** Cancels the rewrite (e.g. Esc in the TUI); reported as "cancelled". */
	signal?: AbortSignal;
}

/** OpenAI Responses marks a preamble as `commentary` in the text signature. */
function isCommentary(block: Record<string, unknown>): boolean {
	const signature = block.textSignature;
	if (typeof signature !== "string" || !signature.startsWith("{")) {
		return false;
	}
	try {
		return asRecord(JSON.parse(signature))?.phase === "commentary";
	} catch {
		return false;
	}
}

/** The answer text of a reply, without any commentary the model streamed first. */
export function assistantText(message: { content: readonly unknown[] }): string {
	const parts: string[] = [];
	for (const part of message.content) {
		const block = asRecord(part);
		if (block?.type === "text" && typeof block.text === "string" && !isCommentary(block)) {
			parts.push(block.text);
		}
	}
	return parts.join("\n").trim();
}

/**
 * Output cap for one rewrite: room for the longest answer the sanitizer
 * accepts (at about two characters a token, so dense scripts fit too), plus
 * the thinking budget on APIs that count reasoning against the same cap.
 */
export function rewriteMaxTokens(
	promptChars: number,
	thinking: RewriteThinking | "off" | undefined,
	modelMaxTokens?: number,
): number {
	const answer = Math.ceil(maxRewriteChars(promptChars) / 2) + 256;
	const reasoning = thinking && thinking !== "off" ? THINKING_ALLOWANCE[thinking] : 0;
	const wanted = answer + reasoning;
	return modelMaxTokens !== undefined && modelMaxTokens > 0
		? Math.min(wanted, modelMaxTokens)
		: wanted;
}

/** Rewrite one prompt. Never throws; failures degrade to the original text. */
async function rewritePrompt(options: RewriteOptions): Promise<RewriteOutcome> {
	const original = options.text;
	const trimmed = original.replace(/\r\n?/g, "\n").trim();
	if (trimmed.length === 0) {
		return { status: "unavailable", text: original, reason: "nothing to rewrite" };
	}
	const resolved = resolveRewriteModel(options.ctx, options.prefs);
	if (!resolved.model) {
		return { status: "unavailable", text: original, reason: resolved.error ?? "no model" };
	}
	const model = resolved.model;

	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	const cancel = (): void => controller.abort();
	if (options.signal?.aborted) {
		controller.abort();
	} else {
		options.signal?.addEventListener("abort", cancel, { once: true });
	}

	const reasoning = options.thinking && options.thinking !== "off" ? options.thinking : undefined;
	const streamOptions: StreamOptions = {
		signal: controller.signal,
		maxTokens: rewriteMaxTokens(trimmed.length, reasoning, model.maxTokens),
		cacheRetention: "none",
		sessionId: randomUUID(),
		...(reasoning ? { reasoning } : {}),
	};
	const context: StreamContext = {
		systemPrompt: REWRITER_SYSTEM_PROMPT,
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: buildUserContent(trimmed, { context: options.context }) }],
				timestamp: Date.now(),
			},
		],
	};

	let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
	const timeoutPromise = new Promise<undefined>((resolve) => {
		timeoutTimer = setTimeout(() => resolve(undefined), timeoutMs + 1_000);
		timeoutTimer.unref?.();
		// A cancel must not wait on a provider that ignores the abort signal.
		options.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
	});

	try {
		const pending: Promise<AssistantReply> = options.ctx.modelRegistry
			.streamSimple(model, context, streamOptions)
			.result();
		// A reply that lands after the timeout or a cancel is dropped, not rejected.
		pending.catch(() => undefined);
		const message = await Promise.race([pending, timeoutPromise]);
		if (!message) {
			controller.abort();
			return {
				status: "unavailable",
				text: original,
				reason: options.signal?.aborted && !timedOut ? "cancelled" : "timed out",
			};
		}
		if (message.stopReason === "aborted") {
			return {
				status: "unavailable",
				text: original,
				reason: timedOut ? "timed out" : "cancelled",
			};
		}
		if (message.stopReason !== "stop") {
			return {
				status: "unavailable",
				text: original,
				reason: message.errorMessage ?? `model stopped: ${message.stopReason}`,
			};
		}
		const sanitized = sanitizeRewrite(trimmed, assistantText(message));
		if (!sanitized.ok) {
			return { status: "unavailable", text: original, reason: sanitized.reason };
		}
		return sanitized.changed
			? { status: "rewritten", text: sanitized.text }
			: { status: "unchanged", text: original };
	} catch (error) {
		return {
			status: "unavailable",
			text: original,
			reason: error instanceof Error ? error.message : String(error),
		};
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", cancel);
		if (timeoutTimer !== undefined) {
			clearTimeout(timeoutTimer);
		}
	}
}

// ---------------------------------------------------------------------------
// Command parsing and formatting
// ---------------------------------------------------------------------------

export type RewriteAction =
	| { action: "improve"; text: string }
	| { action: "model"; value: string | undefined }
	| { action: "context"; value: boolean | undefined }
	| { action: "last" }
	| { action: "help" };

/**
 * Split `/rewrite` arguments into a subcommand or a prompt.
 *
 * A prompt may begin with a subcommand word ("help me fix…", "context menu is
 * broken", "model the user table…"), and Pi has already cleared the editor, so
 * misreading it loses the prompt. A word is a subcommand only when what follows
 * has that subcommand's shape; anything else is a prompt.
 */
export function parseRewriteArgs(args: string): RewriteAction {
	const trimmed = args.trim();
	if (trimmed.length === 0) {
		return { action: "improve", text: "" };
	}
	const { sub, rest } = parseSubcommand(trimmed);
	if ((sub === "help" || sub === "?") && rest.length === 0) {
		return { action: "help" };
	}
	if (sub === "last" && rest.length === 0) {
		return { action: "last" };
	}
	// `model <provider/id>|reset` takes exactly one word shaped like a model
	// reference; "model validation" or a sentence is a prompt.
	if (sub === "model" && !/\s/.test(rest)) {
		if (rest.length === 0) {
			return { action: "model", value: undefined };
		}
		if (rest.toLowerCase() === "reset") {
			return { action: "model", value: "reset" };
		}
		if (parseModelRef(rest)) {
			return { action: "model", value: rest };
		}
	}
	if (sub === "context") {
		if (rest.length === 0) {
			return { action: "context", value: undefined };
		}
		const value = parseOnOff(rest);
		if (value !== undefined) {
			return { action: "context", value };
		}
	}
	return { action: "improve", text: trimmed };
}

export interface LastOutcome {
	kind: "rewritten" | "unchanged" | "unavailable";
	original: string;
	text?: string;
	reason?: string;
	at: number;
}

export function formatLastRewrite(last: LastOutcome | undefined): string {
	if (!last) {
		return "No prompt rewrite yet.";
	}
	const when = new Date(last.at).toISOString().replace("T", " ").slice(0, 19);
	const lines = [`${last.kind} · ${when} UTC`];
	lines.push("", "Original:", last.original);
	if (last.kind === "unchanged") {
		lines.push("", "The prompt was already clear; the rewrite kept it as it was.");
	} else if (last.text !== undefined) {
		lines.push("", "Rewritten:", last.text);
	}
	if (last.reason) {
		lines.push("", `Reason: ${last.reason}`);
	}
	return lines.join("\n");
}

export function formatHelp(prefs: RewritePrefs, env: RewriteEnv): string {
	return commandHelp({
		title: "Prompt rewriter",
		command: "/rewrite",
		specs: REWRITE_SPECS,
		sections: [
			{
				heading: "Settings",
				lines: [
					`model: ${prefs.model ?? "session model"}`,
					`context: ${prefs.context ? "on" : "off"}`,
					`thinking: ${env.thinking ?? "minimal"}`,
					`timeout: ${env.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`,
				],
			},
		],
	});
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

function notify(ctx: ExtensionContext, message: string, type?: "info" | "warning" | "error"): void {
	if (!ctx.hasUI) {
		return;
	}
	ctx.ui.notify(message, type);
}

function canEdit(ctx: ExtensionContext): boolean {
	return ctx.hasUI && (ctx.mode === "tui" || ctx.mode === "rpc");
}

/** Caps Lock and Num Lock, which Kitty reports as modifiers of any key. */
const LOCK_MASK = 64 + 128;

/**
 * Whether raw terminal input is an Escape key press. Pi turns the Kitty
 * keyboard protocol on where the terminal has it (Kitty, Ghostty, WezTerm,
 * foot…), and Escape then arrives as `ESC [ 27 u`, with optional modifier and
 * event-type fields, or as xterm modifyOtherKeys `ESC [ 27 ; 1 ; 27 ~`, rather
 * than as one ESC byte. A key release is not a press; a repeat is.
 */
export function isEscapePress(data: string): boolean {
	if (data === "\x1b") {
		return true;
	}
	if (!data.startsWith("\x1b[")) {
		return false;
	}
	const sequence = data.slice(2);
	const kitty = /^27(?::\d*)?(?::\d+)?(?:;(\d+))?(?::(\d+))?u$/.exec(sequence);
	if (kitty) {
		const modifier = (Number(kitty[1] ?? "1") - 1) & ~LOCK_MASK;
		return modifier === 0 && kitty[2] !== "3";
	}
	const other = /^27;(\d+);27~$/.exec(sequence);
	return other !== null && Number(other[1]) - 1 === 0;
}

/**
 * Run a UI call on a context that may have gone stale. After `/new`,
 * `/resume`, a fork or a reload Pi invalidates the old context, and every
 * call on it throws; once the session has shut down there is nothing to show.
 */
function onUi(state: RewriterState, call: () => void): void {
	if (state.closed) {
		return;
	}
	try {
		call();
	} catch (error) {
		console.error("[prompt-rewriter] UI update failed:", error);
	}
}

/** Run one rewrite with a transient footer line as its progress indicator. */
async function runWithStatus(
	state: RewriterState,
	ctx: ExtensionContext,
	text: string,
	controller: AbortController,
): Promise<RewriteOutcome> {
	let stopListening: (() => void) | undefined;
	if (ctx.mode === "tui") {
		// Esc cancels the rewrite; every other key passes through untouched.
		stopListening = ctx.ui.onTerminalInput((data) => {
			if (controller.signal.aborted || !isEscapePress(data)) return undefined;
			controller.abort();
			return { consume: true };
		});
	}
	if (ctx.hasUI) {
		ctx.ui.setStatus(
			STATUS_KEY,
			stopListening ? "✦ rewriting prompt… (Esc to cancel)" : "✦ rewriting prompt…",
		);
	}
	try {
		return await runRewrite(state, ctx, text, controller.signal);
	} finally {
		try {
			stopListening?.();
		} catch (error) {
			console.error("[prompt-rewriter] failed to remove the Esc listener:", error);
		}
		onUi(state, () => clearTransientStatus(ctx));
	}
}

interface RewriterState {
	env: RewriteEnv;
	/** Settings the user saved; only these are written back to the prefs file. */
	stored: Partial<RewritePrefs> | undefined;
	/** Saved settings over environment seeds over defaults. */
	prefs: RewritePrefs | undefined;
	last: LastOutcome | undefined;
	/** The running rewrite: a second /rewrite is refused, and shutdown cancels it. */
	running: AbortController | undefined;
	/** A newer rewrite command revokes the previous command's editor write. */
	draftVersion: number;
	/** The session shut down: its context is stale and nothing may touch the UI. */
	closed: boolean;
}

function createState(env: RewriteEnv): RewriterState {
	return {
		env,
		stored: undefined,
		prefs: undefined,
		last: undefined,
		running: undefined,
		draftVersion: 0,
		closed: false,
	};
}

function loadSettings(state: RewriterState): void {
	state.stored = loadPrefs(PREFS_FILE, storedPrefs);
	state.prefs = resolvePrefs(state.stored, state.env);
}

function currentPrefs(state: RewriterState): RewritePrefs {
	if (state.prefs === undefined) {
		loadSettings(state);
	}
	return state.prefs as RewritePrefs;
}

/**
 * Save one setting the user changed. Only saved settings are written, so an
 * environment seed (PI_REWRITE_MODEL, PI_REWRITE_CONTEXT) is never frozen
 * into the file by an unrelated change.
 */
async function saveSetting(state: RewriterState, change: Partial<RewritePrefs>): Promise<void> {
	if (state.stored === undefined) {
		loadSettings(state);
	}
	state.stored = { ...state.stored, ...change };
	state.prefs = resolvePrefs(state.stored, state.env);
	await savePrefs(PREFS_FILE, state.stored, "[prompt-rewriter]");
}

function clearTransientStatus(ctx: ExtensionContext): void {
	if (ctx.hasUI) {
		ctx.ui.setStatus(STATUS_KEY, undefined);
	}
}

function contextFor(state: RewriterState, ctx: ExtensionContext): string | undefined {
	if (!currentPrefs(state).context) {
		return undefined;
	}
	try {
		return excerptRecentContext(ctx.sessionManager.getBranch());
	} catch (error) {
		console.error("[prompt-rewriter] failed to read conversation context:", error);
		return undefined;
	}
}

async function runRewrite(
	state: RewriterState,
	ctx: ExtensionContext,
	text: string,
	signal?: AbortSignal,
): Promise<RewriteOutcome> {
	const prefs = currentPrefs(state);
	const outcome = await rewritePrompt({
		ctx,
		prefs,
		text,
		context: contextFor(state, ctx),
		thinking: state.env.thinking,
		timeoutMs: state.env.timeoutMs,
		signal,
	});
	state.last = {
		kind: outcome.status,
		original: text,
		text: outcome.status === "rewritten" ? outcome.text : undefined,
		reason: outcome.reason,
		at: Date.now(),
	};
	return outcome;
}

/** Improve a draft and put the result back into the editor for review. */
async function improveDraft(
	state: RewriterState,
	ctx: ExtensionContext,
	text: string,
): Promise<void> {
	if (!canEdit(ctx)) {
		console.error("[prompt-rewriter] /rewrite requires TUI or RPC mode to review the result.");
		return;
	}
	const draftVersion = ++state.draftVersion;
	if (state.running) {
		// The draft would otherwise be lost: Pi already cleared the editor.
		ctx.ui.setEditorText(text);
		notify(ctx, "A rewrite is already running — your draft is back in the editor.", "warning");
		return;
	}
	// Pi clears the editor before a command runs, so it is empty here unless
	// this command waited in Pi's queue while an earlier /rewrite filled the
	// editor, or the user typed meanwhile. That text is never replaced.
	const editorBefore = ctx.ui.getEditorText();
	const controller = new AbortController();
	state.running = controller;
	let outcome: RewriteOutcome;
	try {
		outcome = await runWithStatus(state, ctx, text, controller);
	} finally {
		if (state.running === controller) state.running = undefined;
	}
	onUi(state, () => deliverDraft(state, ctx, text, outcome, draftVersion, editorBefore));
}

function deliverDraft(
	state: RewriterState,
	ctx: ExtensionContext,
	text: string,
	outcome: RewriteOutcome,
	draftVersion: number,
	editorBefore: string,
): void {
	// TUI typing is observable; RPC cannot read remote editor text, but a newer
	// /rewrite still invalidates this write even when getEditorText() is empty.
	if (state.draftVersion !== draftVersion || ctx.ui.getEditorText() !== editorBefore) {
		notify(
			ctx,
			"Your editor changed — kept it untouched. See /rewrite last for the result.",
			"info",
		);
		return;
	}
	if (editorBefore.trim().length > 0) {
		notify(
			ctx,
			"Your editor already has text — kept it untouched. See /rewrite last for this draft and its result.",
			"info",
		);
		return;
	}
	if (outcome.status === "rewritten") {
		ctx.ui.setEditorText(outcome.text);
		notify(ctx, "Prompt improved — review it and press Enter to send.", "info");
		return;
	}
	if (outcome.status === "unchanged") {
		ctx.ui.setEditorText(text);
		notify(ctx, "Prompt is already clear — left unchanged in the editor.", "info");
		return;
	}
	// Give the draft back: Pi cleared the editor before the command ran.
	ctx.ui.setEditorText(text);
	if (outcome.reason === "cancelled") {
		notify(ctx, "Rewrite cancelled — your draft is back in the editor.", "info");
		return;
	}
	notify(
		ctx,
		`Rewrite unavailable: ${outcome.reason ?? "unknown reason"}. Your draft is back in the editor.`,
		"warning",
	);
}

/** State projected onto the bare-`/rewrite` menu screens. */
interface RewriteMenuState {
	model: string | null;
	context: boolean;
	thinking: string;
	timeout: string;
	last: string;
	models: Array<{ id: string; label: string; description: string }>;
}

/** Bare `/rewrite`: the /goal-style menu with the rewrite settings. */
async function showRewriteMenu(state: RewriterState, ctx: ExtensionCommandContext): Promise<void> {
	type Screen = "main" | "settings" | "model" | "last";
	type Action = "open-model" | "set-model" | "set-context";
	await showExtensionMenu<RewriteMenuState, Screen, Action>(
		ctx,
		(kit) =>
			kit.defineMenu<RewriteMenuState, Screen, Action>({
				start: "main",
				screens: {
					main: ({ state: menu }) => ({
						kind: "actions",
						title: "Prompt rewriter",
						lines: [
							`Model: ${menu.model ?? "session model"}`,
							`Context: ${menu.context ? "on" : "off"}`,
							`Thinking: ${menu.thinking} (environment)`,
							`Timeout: ${menu.timeout} (environment)`,
						],
						items: [
							{
								id: "model",
								label: "Rewrite model",
								description: menu.model ?? "session model",
								to: "model",
							},
							{ id: "last", label: "Last rewrite", to: "last" },
							{ id: "settings", label: "Settings", to: "settings" },
							{ id: "close", label: "Close", close: true },
						],
						hint: "close",
					}),
					settings: ({ state: menu }) => ({
						kind: "settings",
						title: "Prompt rewriter settings",
						lines: [
							`Preferences · ${agentFilePath(PREFS_FILE)}`,
							"Thinking and timeout come from the environment.",
						],
						items: [
							{
								id: "model",
								label: "Rewrite model",
								description: "Model used to rewrite prompts before sending.",
								currentValue: menu.model ?? "session model",
								action: "open-model",
							},
							{
								id: "context",
								label: "Conversation context",
								description: "Include a short recent-conversation excerpt to resolve references.",
								currentValue: menu.context ? "On" : "Off",
								values: ["On", "Off"],
								action: "set-context",
							},
						],
					}),
					model: ({ state: menu }) => ({
						kind: "choice",
						title: "Rewrite model",
						lines: ["The rewriter uses this model; the session model is the default."],
						items: [
							{
								id: "session",
								label: "Session model",
								description: "Use whatever model this session runs (default)",
							},
							...menu.models,
						],
						currentItemId: menu.model ?? "session",
						enableSearch: true,
						action: "set-model",
						hint: "back",
					}),
					last: ({ state: menu }) => ({
						kind: "detail",
						title: "Prompt rewriter — last rewrite",
						lines: menu.last.split("\n"),
						hint: "back",
					}),
				},
				actions: {
					"open-model": () => ({ kind: "to", screen: "model" }),
					"set-model": async ({ itemId, ctx: menuCtx }) => {
						if (itemId === "session") {
							await saveSetting(state, { model: null });
							notify(menuCtx, "Rewrite model reset to the session model.", "info");
							return { kind: "back" };
						}
						// Item ids are `${provider}/${id}` of an available model, kept whole:
						// either part may contain a slash.
						if (!parseModelRef(itemId)) {
							notify(menuCtx, `Invalid model "${itemId}" — expected provider/model.`, "warning");
							return { kind: "rejected" };
						}
						await saveSetting(state, { model: itemId });
						notify(menuCtx, `Rewrite model set to ${itemId}.`, "info");
						return { kind: "back" };
					},
					"set-context": async ({ value, ctx: menuCtx }) => {
						const next = value !== "Off";
						await saveSetting(state, { context: next });
						notify(menuCtx, `Rewrite context ${next ? "on" : "off"}.`, "info");
						return { kind: "stay" };
					},
				},
			}),
		{
			getState: (menuCtx) => ({
				model: currentPrefs(state).model,
				context: currentPrefs(state).context,
				thinking: state.env.thinking ?? "minimal",
				timeout: `${state.env.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`,
				last: formatLastRewrite(state.last),
				models: menuCtx.modelRegistry.getAvailable().map((model) => ({
					id: `${model.provider}/${model.id}`,
					label: `${model.provider}/${model.id}`,
					description: model.label ?? model.name,
				})),
			}),
		},
	);
}

export default function promptRewriter(pi: ExtensionAPI): void {
	const state = createState(readEnv(process.env));

	pi.on("session_start", () => {
		state.closed = false;
		loadSettings(state);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		// The rewrite's context dies with the session: cancel it, and keep its
		// late result away from the UI.
		state.running?.abort();
		clearTransientStatus(ctx);
		state.closed = true;
	});

	pi.registerCommand("rewrite", {
		description: "Rewrite a prompt before sending it (/rewrite help)",
		getArgumentCompletions: (prefix) => argumentCompletions(REWRITE_SPECS, prefix),
		handler: async (args, ctx) => {
			await runRewriteCommand(state, args, ctx);
		},
	});
}

async function runRewriteCommand(
	state: RewriterState,
	args: string,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const parsed = parseRewriteArgs(args);
	switch (parsed.action) {
		case "help": {
			await showHelp(ctx, formatHelp(currentPrefs(state), state.env));
			return;
		}
		case "last": {
			await showText(ctx, "Prompt rewriter — last", formatLastRewrite(state.last));
			return;
		}
		case "context": {
			const next = parsed.value ?? !currentPrefs(state).context;
			await saveSetting(state, { context: next });
			notify(ctx, `Rewrite context ${next ? "on" : "off"}.`, "info");
			return;
		}
		case "model": {
			if (parsed.value === undefined) {
				notify(ctx, `Rewrite model: ${currentPrefs(state).model ?? "session model"}.`, "info");
				return;
			}
			if (parsed.value === "reset") {
				await saveSetting(state, { model: null });
				notify(ctx, "Rewrite model reset to the session model.", "info");
				return;
			}
			// parseRewriteArgs only passes values shaped like provider/id.
			const found = findModel(ctx, parsed.value);
			if (!found) {
				notify(ctx, `Model ${parsed.value} not found.`, "warning");
				return;
			}
			await saveSetting(state, { model: `${found.provider}/${found.id}` });
			notify(ctx, `Rewrite model set to ${parsed.value}.`, "info");
			return;
		}
		case "improve": {
			if (parsed.text.length === 0) {
				if (menuSupported(ctx)) {
					await showRewriteMenu(state, ctx);
					return;
				}
				notify(ctx, "Nothing to rewrite — pass the prompt: /rewrite <prompt>", "info");
				return;
			}
			await improveDraft(state, ctx, parsed.text);
			return;
		}
	}
}
