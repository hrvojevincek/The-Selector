import type { FindMixesInput, FindMixesOutput } from "$lib/types/jobs";
import type { MixSearchResult } from "$lib/types/mix";
import { getCache } from "../cache";
import { getYoutubeApiKey } from "../env";
import {
	findMixesForArtist as findMixcloudMixes,
	MIXCLOUD_REQUEST_BUDGET_MS,
} from "../mixcloud/client";
import { normalizeArtistName, rankAndLimit } from "../mixes/rank";
import { searchDjMixes } from "../youtube/client";

const CACHE_TTL_SECONDS = 60 * 60 * 24;
const DEFAULT_MAX_RESULTS = 10;
/** Candidates fetched per platform before global ranking. */
const PER_PLATFORM_FETCH = 8;
/** Max parallel artist lookups per request. */
const CONCURRENCY = 3;

/** Run async work over items with a fixed worker pool. */
async function mapWithConcurrency<T, R>(
	items: T[],
	concurrency: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let index = 0;

	async function worker() {
		while (index < items.length) {
			const current = index++;
			results[current] = await fn(items[current]);
		}
	}

	await Promise.all(
		Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
	);
	return results;
}

function mixesFromSettled(
	result: PromiseSettledResult<MixSearchResult[]>,
): MixSearchResult[] {
	return result.status === "fulfilled" ? result.value : [];
}

/**
 * Finds DJ mixes for each artist via Mixcloud and YouTube.
 * A failure on one platform still returns the other platform's hits.
 * Throws when no attempted platform completed a successful search.
 * Results are keyed by Spotify artist ID and cached for 24h per normalized name
 * when Mixcloud succeeds and YouTube succeeds or is unset.
 */
export async function findMixesJob(
	input: FindMixesInput,
): Promise<FindMixesOutput> {
	const start = Date.now();
	const deadlineMs = start + MIXCLOUD_REQUEST_BUDGET_MS;
	const cache = getCache();
	const maxResults = input.options?.maxResultsPerArtist ?? DEFAULT_MAX_RESULTS;
	const results: Record<string, MixSearchResult[]> = {};
	let cached = 0;
	let fetched = 0;

	await mapWithConcurrency(input.artists, CONCURRENCY, async (artist) => {
		const cacheKey = `mixes:artist:${normalizeArtistName(artist.name)}`;
		const cachedResult = await cache.get<MixSearchResult[]>(cacheKey);

		if (cachedResult) {
			results[artist.spotifyId] = cachedResult;
			cached++;
			return;
		}

		const [mixcloudSettled, youtubeSettled] = await Promise.allSettled([
			findMixcloudMixes(artist.name, PER_PLATFORM_FETCH, { deadlineMs }),
			searchDjMixes(artist.name, PER_PLATFORM_FETCH),
		]);

		const mixcloudResults = mixesFromSettled(mixcloudSettled);
		const youtubeResults = mixesFromSettled(youtubeSettled);
		const mixcloudSucceeded = mixcloudSettled.status === "fulfilled";
		const youtubeAttempted = Boolean(getYoutubeApiKey());
		const youtubeSucceeded =
			youtubeAttempted && youtubeSettled.status === "fulfilled";

		if (!mixcloudSucceeded && !youtubeSucceeded) {
			throw new Error(
				`Mix search failed for ${artist.name}: no platform completed a successful search`,
			);
		}

		const combined = rankAndLimit(
			artist.name,
			[...mixcloudResults, ...youtubeResults],
			maxResults,
		);

		const youtubeOkOrSkipped =
			!youtubeAttempted || youtubeSettled.status === "fulfilled";
		if (mixcloudSucceeded && youtubeOkOrSkipped) {
			await cache.set(cacheKey, combined, CACHE_TTL_SECONDS);
		}

		results[artist.spotifyId] = combined;
		fetched++;
	});

	return {
		results,
		meta: {
			cached,
			fetched,
			durationMs: Date.now() - start,
		},
	};
}
