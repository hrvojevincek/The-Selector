import { afterEach, describe, expect, it, vi } from "vitest";
import { searchDjMixes } from "../youtube/client.js";
import { findMixesJob } from "./find-mixes.js";

const youtubeEnv = vi.hoisted(() => ({
	apiKey: "test-youtube-key" as string | undefined,
}));

vi.mock("../env", () => ({
	getYoutubeApiKey: () => youtubeEnv.apiKey,
}));

vi.mock("../cache", () => ({
	getCache: () => ({
		async get() {
			return null;
		},
		async set() {},
	}),
}));

vi.mock("../youtube/client", () => ({
	searchDjMixes: vi.fn(async () => [
		{
			title: "Unrelated late night set",
			url: "https://www.youtube.com/watch?v=ytmix1",
			key: "youtube:ytmix1",
			platform: "youtube",
			duration: 5400,
			playCount: 10,
			thumbnail: null,
			embedUrl: "https://www.youtube.com/embed/ytmix1",
			source: "search",
		},
	]),
}));

const ARTIST = "Caribou";
const MIX_URL = "https://www.mixcloud.com/caribou/essential-mix/";
const MIX_KEY = "/caribou/essential-mix/";

function jsonResponse(body: unknown) {
	return {
		ok: true,
		status: 200,
		json: async () => body,
	};
}

describe("findMixesJob Mixcloud ranking", () => {
	afterEach(() => {
		youtubeEnv.apiKey = "test-youtube-key";
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("includes Mixcloud hits in the ranked output", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | URL | Request) => {
				const url = new URL(
					typeof input === "string"
						? input
						: input instanceof URL
							? input.href
							: input.url,
				);

				if (
					url.origin === "https://api.mixcloud.com" &&
					url.pathname === "/search/" &&
					url.searchParams.get("type") === "cloudcast" &&
					url.searchParams.get("q") === ARTIST
				) {
					return jsonResponse({
						data: [
							{
								key: MIX_KEY,
								url: MIX_URL,
								name: "Caribou Essential Mix",
								play_count: 900,
								audio_length: 4200,
								pictures: { large: "https://example.com/caribou.jpg" },
							},
						],
					});
				}

				if (
					url.origin === "https://api.mixcloud.com" &&
					url.pathname === "/search/" &&
					url.searchParams.get("type") === "user"
				) {
					return jsonResponse({ data: [] });
				}

				throw new Error(`unexpected fetch: ${url.toString()}`);
			}),
		);

		const output = await findMixesJob({
			artists: [{ spotifyId: "spotify-caribou", name: ARTIST }],
			options: { maxResultsPerArtist: 10 },
		});

		const ranked = output.results["spotify-caribou"];
		expect(ranked?.map((mix) => mix.platform)).toEqual(["mixcloud", "youtube"]);
		expect(ranked?.[0]).toMatchObject({
			title: "Caribou Essential Mix",
			url: MIX_URL,
			key: `mixcloud:${MIX_KEY}`,
			platform: "mixcloud",
			source: "search",
		});
		expect(output.meta.cached).toBe(0);
		expect(output.meta.fetched).toBe(1);
	});

	it("returns YouTube hits when Mixcloud fails for an artist", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({
				ok: false,
				status: 500,
				json: async () => ({}),
			})),
		);

		const output = await findMixesJob({
			artists: [{ spotifyId: "spotify-caribou", name: ARTIST }],
			options: { maxResultsPerArtist: 10 },
		});

		const ranked = output.results["spotify-caribou"];
		expect(ranked?.map((mix) => mix.platform)).toEqual(["youtube"]);
		expect(ranked?.[0]).toMatchObject({
			title: "Unrelated late night set",
			platform: "youtube",
			key: "youtube:ytmix1",
		});
		expect(output.meta.fetched).toBe(1);
	});

	it("returns Mixcloud hits when YouTube fails for an artist", async () => {
		vi.mocked(searchDjMixes).mockRejectedValueOnce(
			new Error("YouTube API error 403"),
		);

		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | URL | Request) => {
				const url = new URL(
					typeof input === "string"
						? input
						: input instanceof URL
							? input.href
							: input.url,
				);

				if (
					url.origin === "https://api.mixcloud.com" &&
					url.pathname === "/search/" &&
					url.searchParams.get("type") === "cloudcast" &&
					url.searchParams.get("q") === ARTIST
				) {
					return jsonResponse({
						data: [
							{
								key: MIX_KEY,
								url: MIX_URL,
								name: "Caribou Essential Mix",
								play_count: 900,
								audio_length: 4200,
								pictures: { large: "https://example.com/caribou.jpg" },
							},
						],
					});
				}

				if (
					url.origin === "https://api.mixcloud.com" &&
					url.pathname === "/search/" &&
					url.searchParams.get("type") === "user"
				) {
					return jsonResponse({ data: [] });
				}

				throw new Error(`unexpected fetch: ${url.toString()}`);
			}),
		);

		const output = await findMixesJob({
			artists: [{ spotifyId: "spotify-caribou", name: ARTIST }],
			options: { maxResultsPerArtist: 10 },
		});

		const ranked = output.results["spotify-caribou"];
		expect(ranked?.map((mix) => mix.platform)).toEqual(["mixcloud"]);
		expect(ranked?.[0]).toMatchObject({
			title: "Caribou Essential Mix",
			url: MIX_URL,
			platform: "mixcloud",
		});
		expect(output.meta.fetched).toBe(1);
	});

	it("returns YouTube hits when Mixcloud 403 Retry-After exceeds the request budget", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({
				ok: false,
				status: 403,
				headers: {
					get: (name: string) => (name === "Retry-After" ? "452" : null),
				},
				json: async () => ({
					error: { retry_after: 452, type: "RateLimitException" },
				}),
			})),
		);

		const started = Date.now();
		const output = await findMixesJob({
			artists: [{ spotifyId: "spotify-caribou", name: ARTIST }],
			options: { maxResultsPerArtist: 10 },
		});

		expect(Date.now() - started).toBeLessThan(1000);
		expect(
			output.results["spotify-caribou"]?.map((mix) => mix.platform),
		).toEqual(["youtube"]);
		expect(output.meta.fetched).toBe(1);
	});

	it("fails when Mixcloud and YouTube both fail for an artist", async () => {
		vi.mocked(searchDjMixes).mockRejectedValueOnce(
			new Error("YouTube API error 403"),
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({
				ok: false,
				status: 500,
				json: async () => ({}),
			})),
		);

		await expect(
			findMixesJob({
				artists: [{ spotifyId: "spotify-caribou", name: ARTIST }],
				options: { maxResultsPerArtist: 10 },
			}),
		).rejects.toThrow(/no platform completed a successful search/);
	});

	it("fails when Mixcloud fails and YouTube is not configured", async () => {
		youtubeEnv.apiKey = undefined;
		vi.mocked(searchDjMixes).mockResolvedValueOnce([]);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({
				ok: false,
				status: 500,
				json: async () => ({}),
			})),
		);

		await expect(
			findMixesJob({
				artists: [{ spotifyId: "spotify-caribou", name: ARTIST }],
				options: { maxResultsPerArtist: 10 },
			}),
		).rejects.toThrow(/no platform completed a successful search/);
	});
});
