/** Usage payload normalization and the session-shared disk cache. */
import fs from "node:fs";
import { agentFilePath, writeTextFileAtomic } from "../shared/command-kit.ts";
import { asRecord } from "../shared/record-guards.ts";

/** Account balance for pay-as-you-go providers (e.g. the DeepSeek API). */
export interface UsageBalance {
	currency: string;
	total: number;
}

/** Percentages per window key, plus optional plan, reset times (ms epoch), and balance. */
export interface UsageData {
	windows: Record<string, number>;
	plan?: string;
	resets?: Record<string, number>;
	balance?: UsageBalance;
	resetsLeft?: number;
}

interface DiskCacheRecord {
	data: UsageData;
	fetchedAt: number;
}

type DiskCache = Record<string, DiskCacheRecord>;

let cacheFile: string | undefined;
export function getCacheFile(): string {
	cacheFile ??= agentFilePath("subscription-usage-cache.json");
	return cacheFile;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function normalizePercent(value: unknown): number | undefined {
	const percent = finiteNumber(value);
	return percent === undefined ? undefined : Math.min(100, Math.max(0, percent));
}

function normalizeResets(value: unknown): Record<string, number> | undefined {
	const record = asRecord(value);
	if (!record) return undefined;
	const entries = Object.entries(record).flatMap(([key, reset]) => {
		const value = finiteNumber(reset);
		return value !== undefined && value >= 0 ? [[key, value] as const] : [];
	});
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function normalizeBalance(value: unknown): UsageBalance | undefined {
	const record = asRecord(value);
	if (!record) return undefined;
	const currency = typeof record.currency === "string" ? record.currency.trim().toUpperCase() : "";
	const total = finiteNumber(record.total);
	if (!currency || total === undefined) return undefined;
	return { currency, total };
}

function normalizeResetsLeft(value: unknown): number | undefined {
	const count = finiteNumber(value);
	return count !== undefined && count >= 0 ? Math.floor(count) : undefined;
}

/** Decode provider or disk-cache data before it reaches rendering or scheduling. */
export function normalizeUsageData(value: unknown): UsageData | undefined {
	const record = asRecord(value);
	const windowsRecord = asRecord(record?.windows);
	const balance = normalizeBalance(record?.balance);
	if (!windowsRecord && !balance) return undefined;

	const windows = windowsRecord
		? (Object.fromEntries(
				Object.entries(windowsRecord).flatMap(([key, percent]) => {
					const normalized = normalizePercent(percent);
					return normalized === undefined ? [] : [[key, normalized] as const];
				}),
			) as Record<string, number>)
		: {};
	if (Object.keys(windows).length === 0 && !balance) return undefined;

	const plan = typeof record?.plan === "string" ? record.plan.trim() : undefined;
	const resets = normalizeResets(record?.resets);
	const resetsLeft = normalizeResetsLeft(record?.resetsLeft);
	return {
		windows,
		...(plan ? { plan } : {}),
		...(resets ? { resets } : {}),
		...(balance ? { balance } : {}),
		...(resetsLeft !== undefined ? { resetsLeft } : {}),
	};
}

function normalizeDiskCache(value: unknown): DiskCache {
	const record = asRecord(value);
	if (!record) return {};
	const entries = Object.entries(record).flatMap(([providerId, candidate]) => {
		const cacheRecord = asRecord(candidate);
		const data = normalizeUsageData(cacheRecord?.data);
		const fetchedAt = finiteNumber(cacheRecord?.fetchedAt);
		return data && fetchedAt !== undefined && fetchedAt >= 0
			? [[providerId, { data, fetchedAt }] as const]
			: [];
	});
	return Object.fromEntries(entries);
}

let diskCacheSnapshot: DiskCache = {};
let diskCacheWriteQueue: Promise<void> = Promise.resolve();

/** The cache file as it is now, or undefined when it is missing, unreadable or half-written. */
async function readDiskCache(): Promise<DiskCache | undefined> {
	try {
		const raw = await fs.promises.readFile(getCacheFile(), "utf8");
		return normalizeDiskCache(JSON.parse(raw) as unknown);
	} catch {
		return undefined;
	}
}

export async function loadDiskCache(): Promise<DiskCache> {
	// Keep the last valid snapshot during a partial read or file collision.
	diskCacheSnapshot = (await readDiskCache()) ?? diskCacheSnapshot;
	return diskCacheSnapshot;
}

/** Per provider, the newer of two cache records. */
function mergeNewest(a: DiskCache, b: DiskCache): DiskCache {
	const merged: DiskCache = { ...a };
	for (const [providerId, record] of Object.entries(b)) {
		const current = merged[providerId];
		if (!current || record.fetchedAt > current.fetchedAt) merged[providerId] = record;
	}
	return merged;
}

/**
 * Store one provider's usage, stamped `fetchedAt`. The file is re-read right
 * before the write and merged entry by entry, newest first, so another Pi
 * process's newer records survive and a failed read never rolls them back.
 */
export async function saveDiskCache(
	providerId: string,
	data: UsageData,
	fetchedAt = Date.now(),
): Promise<void> {
	const previous = diskCacheWriteQueue;
	const operation = (async () => {
		try {
			await previous;
		} catch {
			// A failed write must not block later cache updates.
		}
		const onDisk = await readDiskCache();
		const next = mergeNewest(diskCacheSnapshot, onDisk ?? {});
		next[providerId] = { data: normalizeUsageData(data) ?? data, fetchedAt };
		await writeTextFileAtomic(getCacheFile(), JSON.stringify(next, null, 2));
		diskCacheSnapshot = next;
	})();
	diskCacheWriteQueue = operation.then(
		() => undefined,
		() => undefined,
	);
	try {
		await operation;
	} catch (error) {
		console.error("[subscription-usage] failed to write disk cache:", error);
	}
}
