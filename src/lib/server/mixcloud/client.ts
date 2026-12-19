import type { MixSearchResult } from "$lib/types/mix";
import type {
	MixcloudCloudcast,
	MixcloudSearchResponse,
	MixcloudUser,
} from "$lib/types/mixcloud";
import { normalizeArtistName, rankAndLimit } from "../mixes/rank";

const BASE_URL = "https://api.mixcloud.com";

/**
 * Mix search must finish inside one serverless request.
 * Mixcloud 403 `Retry-After` is often minutes (docs example: 452s).
 */
export const MIXCLOUD_REQUEST_BUDGET_MS = 10_000;

/** Leave time after a wait so the retry fetch can still complete. */
const RETRY_RESERVE_MS = 500;

type MixcloudRateLimitBody = {
	error?: { retry_after?: number };
};

export type MixcloudFetchOptions = {
	/** Absolute epoch ms after which retries must not sleep. */
	deadlineMs?: number;
};

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function headerValue(response: Response, name: string): string | null {
	if (typeof response.headers?.get !== "function") return null;
	return response.headers.get(name);
}

function parseRetryAfterMs(value: string): number | null {
	const seconds = Number(value);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return seconds * 1000;
	}

	const dateMs = Date.parse(value);
	if (!Number.isNaN(dateMs)) {
		return Math.max(0, dateMs - Date.now());
	}

	return null;
}

async function readRetryAfterMs(response: Response): Promise<number | null> {
	const header = headerValue(response, "Retry-After");
	if (header) {
		const fromHeader = parseRetryAfterMs(header);
		if (fromHeader !== null) return fromHeader;
	}

	try {
		const body = (await response.json()) as MixcloudRateLimitBody;
		const retryAfter = body.error?.retry_after;
		if (
			typeof retryAfter === "number" &&
			Number.isFinite(retryAfter) &&
			retryAfter >= 0
		) {
			return retryAfter * 1000;
		}
	} catch {
		return null;
	}

	return null;
}

function remainingBudgetMs(deadlineMs: number): number {
	return deadlineMs - Date.now() - RETRY_RESERVE_MS;
}

function resolveDeadlineMs(options: MixcloudFetchOptions): number {
	return options.deadlineMs ?? Date.now() + MIXCLOUD_REQUEST_BUDGET_MS;
}

async function mixcloudFetch<T>(
	path: string,
	options: MixcloudFetchOptions = {},
	attempt = 0,
): Promise<T> {
	const url = path.startsWith("https://") ? path : `${BASE_URL}${path}`;
	const deadlineMs = resolveDeadlineMs(options);
	const response = await fetch(url, {
		headers: { Accept: "application/json" },
	});

	if (response.status === 403 && attempt < 1) {
		const retryAfterMs = await readRetryAfterMs(response);
		if (
			retryAfterMs !== null &&
			retryAfterMs <= remainingBudgetMs(deadlineMs)
		) {
			await sleep(retryAfterMs);
			return mixcloudFetch<T>(path, { deadlineMs }, attempt + 1);
		}
	}

	if (!response.ok) {
		throw new Error(`Mixcloud API error ${response.status} for ${url}`);
	}

	return response.json() as Promise<T>;
}

export { normalizeArtistName } from "../mixes/rank";

export function toEmbedUrl(mixUrl: string): string {
	return `https://www.mixcloud.com/widget/iframe/?hide_cover=1&light=1&feed=${encodeURIComponent(mixUrl)}`;
}

export function mapCloudcastToResult(
	cloudcast: MixcloudCloudcast,
	source: "search" | "user",
): MixSearchResult {
	return {
		title: cloudcast.name,
		url: cloudcast.url,
		key: `mixcloud:${cloudcast.key}`,
		platform: "mixcloud",
		duration: cloudcast.audio_length ?? 0,
		playCount: cloudcast.play_count ?? 0,
		thumbnail:
			cloudcast.pictures?.large ??
			cloudcast.pictures?.medium ??
			cloudcast.pictures?.small ??
			null,
		embedUrl: toEmbedUrl(cloudcast.url),
		source,
	};
}

export { rankAndLimit };

export async function searchCloudcasts(
	query: string,
	limit = 20,
	options: MixcloudFetchOptions = {},
): Promise<MixcloudCloudcast[]> {
	const params = new URLSearchParams({
		q: query,
		type: "cloudcast",
		limit: String(limit),
	});
	const response = await mixcloudFetch<MixcloudSearchResponse>(
		`/search/?${params.toString()}`,
		options,
	);
	return (response.data ?? []) as MixcloudCloudcast[];
}

export async function searchUsers(
	query: string,
	limit = 5,
	options: MixcloudFetchOptions = {},
): Promise<MixcloudUser[]> {
	const params = new URLSearchParams({
		q: query,
		type: "user",
		limit: String(limit),
	});
	const response = await mixcloudFetch<MixcloudSearchResponse>(
		`/search/?${params.toString()}`,
		options,
	);
	return (response.data ?? []) as MixcloudUser[];
}

/** Pick the best Mixcloud user match; requires score ≥ 30 (partial username match). */
export function pickBestUserMatch(
	artistName: string,
	users: MixcloudUser[],
): MixcloudUser | null {
	if (!users.length) return null;
	const normalized = normalizeArtistName(artistName);

	let best: MixcloudUser | null = null;
	let bestScore = -1;

	for (const user of users) {
		const candidate = normalizeArtistName(user.name);
		const username = normalizeArtistName(user.username);
		let score = 0;
		if (candidate === normalized || username === normalized) score = 100;
		else if (candidate.includes(normalized) || normalized.includes(candidate))
			score = 50;
		else if (username.includes(normalized.replace(/\s+/g, ""))) score = 30;

		if (score > bestScore) {
			bestScore = score;
			best = user;
		}
	}

	return bestScore >= 30 ? best : null;
}

export async function getUserCloudcasts(
	username: string,
	limit = 20,
	options: MixcloudFetchOptions = {},
): Promise<MixcloudCloudcast[]> {
	const response = await mixcloudFetch<{ data?: MixcloudCloudcast[] }>(
		`/${encodeURIComponent(username)}/cloudcasts/?limit=${limit}`,
		options,
	);
	return response.data ?? [];
}

/**
 * Search Mixcloud for cloudcasts and a matched user profile, merge, rank, and limit.
 * Used by {@link findMixesJob} — not cached at this layer.
 */
export async function findMixesForArtist(
	artistName: string,
	maxResults = 5,
	options: MixcloudFetchOptions = {},
): Promise<MixSearchResult[]> {
	const fetchOptions: MixcloudFetchOptions = {
		deadlineMs: resolveDeadlineMs(options),
	};

	const [cloudcastSettled, usersSettled] = await Promise.allSettled([
		searchCloudcasts(artistName, 20, fetchOptions),
		searchUsers(artistName, 5, fetchOptions),
	]);

	if (
		cloudcastSettled.status === "rejected" &&
		usersSettled.status === "rejected"
	) {
		throw cloudcastSettled.reason;
	}

	const mixes: MixSearchResult[] = [];
	if (cloudcastSettled.status === "fulfilled") {
		for (const cloudcast of cloudcastSettled.value) {
			mixes.push(mapCloudcastToResult(cloudcast, "search"));
		}
	}

	const users = usersSettled.status === "fulfilled" ? usersSettled.value : [];
	const matchedUser = pickBestUserMatch(artistName, users);
	if (matchedUser) {
		try {
			const userMixes = await getUserCloudcasts(
				matchedUser.username,
				20,
				fetchOptions,
			);
			for (const cloudcast of userMixes) {
				mixes.push(mapCloudcastToResult(cloudcast, "user"));
			}
		} catch {
			// Keep cloudcast search hits when the matched profile lookup fails.
		}
	}

	return rankAndLimit(artistName, mixes, maxResults);
}
