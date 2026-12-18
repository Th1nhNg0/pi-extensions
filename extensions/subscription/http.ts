/** Timeout-bounded JSON requests shared by the usage providers. */
const FETCH_TIMEOUT_MS = 10_000;

/** A non-2xx provider response; `status` lets callers tell auth rejections apart. */
export class HttpStatusError extends Error {
	readonly status: number;
	constructor(status: number) {
		super(`HTTP ${status}`);
		this.name = "HttpStatusError";
		this.status = status;
	}
}

/** Signal for one provider request: the caller's abort plus a hard timeout. */
function requestSignal(signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * One provider request: timeout-bounded, the body drained on a non-2xx status
 * so the socket is released, and an HttpStatusError for that status.
 */
export async function fetchJson<T>(
	url: string,
	init: RequestInit,
	signal?: AbortSignal,
): Promise<T> {
	const res = await fetch(url, { ...init, signal: requestSignal(signal) });
	if (!res.ok) {
		await res.body?.cancel().catch(() => undefined);
		throw new HttpStatusError(res.status);
	}
	return (await res.json()) as T;
}
