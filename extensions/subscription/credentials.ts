/**
 * Usage-provider credentials, resolved through Pi's model registry so they
 * match what Pi itself sends: `!command` and `$VAR` keys, a stored credential
 * winning over the environment, and OAuth tokens refreshed before they expire.
 */

/** The slice of Pi's `ModelRegistry` this extension reads credentials from. */
export interface CredentialSource {
	/** Resolve the provider's request auth; rejects when a stored key or OAuth refresh fails. */
	getProviderAuth(provider: string): Promise<{ auth: { apiKey?: string } } | undefined>;
	/** Whether the provider has a working credential, without resolving it. */
	getProviderAuthStatus(provider: string): { configured: boolean };
	/** Whether the provider's credential is an OAuth login. */
	isUsingOAuth(model: { provider: string }): boolean;
}

/**
 * Thrown when no usable credential (API key or OAuth token) exists for the
 * account. Kept distinct from real fetch failures so `/usage refresh` can
 * report a provider as unavailable instead of failed/retried.
 */
export class MissingCredentialError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MissingCredentialError";
	}
}

/** First non-empty (trimmed) value among the given environment variables. */
export function envValue(
	names: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	for (const name of names) {
		const value = env[name]?.trim();
		if (value) return value;
	}
	return undefined;
}

/**
 * Codex access-token variables Pi does not read itself. They are a fallback,
 * used only when Pi has no `openai-codex` login.
 */
export const CODEX_TOKEN_ENV = [
	"OPENAI_CODEX_TOKEN",
	"CODEX_ACCESS_TOKEN",
	"CHATGPT_ACCESS_TOKEN",
] as const;

/** How to configure each polled provider, named in the "no key" message. */
const CREDENTIAL_HINTS: Readonly<Record<string, string>> = {
	"opencode-go": "/login opencode-go or OPENCODE_API_KEY",
	deepseek: "/login deepseek or DEEPSEEK_API_KEY",
	"openai-codex": `/login openai-codex or ${CODEX_TOKEN_ENV.join(" / ")}`,
};

/**
 * The provider's API key or OAuth access token as Pi resolves it, then the
 * given fallback variables. Throws MissingCredentialError when neither has
 * one; a stored credential that fails to resolve rejects with Pi's error.
 */
export async function resolveUsageKey(
	source: CredentialSource | undefined,
	providerId: string,
	fallbackEnv: readonly string[] = [],
	env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
	const resolved = source ? await source.getProviderAuth(providerId) : undefined;
	const key = resolved?.auth.apiKey?.trim() || envValue(fallbackEnv, env);
	if (key) return key;
	const hint = CREDENTIAL_HINTS[providerId];
	throw new MissingCredentialError(`no credential for ${providerId}${hint ? ` (${hint})` : ""}`);
}

/** Whether a usage provider has credentials configured, without making a request. */
export function hasUsageCredential(
	source: CredentialSource | undefined,
	providerId: string,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (providerId === "openai-codex" && envValue(CODEX_TOKEN_ENV, env)) return true;
	if (!source || !(providerId in CREDENTIAL_HINTS || providerId === "openai")) return false;
	try {
		// The unified OpenAI provider also takes API keys, which are not ChatGPT
		// plans: only its OAuth login counts.
		if (providerId === "openai") return source.isUsingOAuth({ provider: providerId });
		return source.getProviderAuthStatus(providerId).configured;
	} catch {
		return false;
	}
}
