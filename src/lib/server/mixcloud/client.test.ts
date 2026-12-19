import { afterEach, describe, expect, it, vi } from "vitest";
import { findMixesForArtist } from "./client.js";

const ARTIST = "Four Tet";
const MIX_URL = "https://www.mixcloud.com/fourtet/essential-mix/";
const MIX_KEY = "/fourtet/essential-mix/";

type FetchInput = string | URL | Request;

function jsonResponse(body: unknown) {
	return {
		ok: true,
		status: 200,
		json: async () => body,
	};
}

function installFetch(cloudcasts: unknown[], users: unknown[] = []) {
	const fetchMock = vi.fn(async (input: FetchInput) => {
		const url = new URL(
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url,
		);

		if (
			url.pathname === "/search/" &&
			url.searchParams.get("type") === "cloudcast"
		) {
			return jsonResponse({ data: cloudcasts });
		}
		if (
			url.pathname === "/search/" &&
			url.searchParams.get("type") === "user"
		) {
			return jsonResponse({ data: users });
		}

		throw new Error(`unexpected Mixcloud fetch: ${url.toString()}`);
	});

	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

describe("findMixesForArtist", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("returns a mapped mix when Mixcloud search succeeds", async () => {
		const fetchMock = installFetch([
			{
				key: MIX_KEY,
				url: MIX_URL,
				name: "Four Tet Essential Mix",
				play_count: 1200,
				audio_length: 3600,
				pictures: {
					large: "https://example.com/four-tet.jpg",
					medium: "https://example.com/four-tet-medium.jpg",
				},
				user: { name: "Four Tet", username: "fourtet" },
			},
		]);

		const results = await findMixesForArtist(ARTIST, 5);

		expect(results).toEqual([
			{
				title: "Four Tet Essential Mix",
				url: MIX_URL,
				key: `mixcloud:${MIX_KEY}`,
				platform: "mixcloud",
				duration: 3600,
				playCount: 1200,
				thumbnail: "https://example.com/four-tet.jpg",
				embedUrl: `https://www.mixcloud.com/widget/iframe/?hide_cover=1&light=1&feed=${encodeURIComponent(MIX_URL)}`,
				source: "search",
			},
		]);

		const searchUrls = fetchMock.mock.calls.map(
			(call) => new URL(String(call[0])),
		);
		expect(
			searchUrls.some(
				(url) =>
					url.origin === "https://api.mixcloud.com" &&
					url.pathname === "/search/" &&
					url.searchParams.get("type") === "cloudcast" &&
					url.searchParams.get("q") === ARTIST,
			),
		).toBe(true);
	});

	it("returns no mixes when Mixcloud search is empty", async () => {
		const fetchMock = installFetch([]);

		const results = await findMixesForArtist("Nobody McEmpty", 5);

		expect(results).toEqual([]);
		expect(
			fetchMock.mock.calls.some((call) =>
				String(call[0]).includes("type=cloudcast"),
			),
		).toBe(true);
		expect(
			fetchMock.mock.calls.some((call) =>
				String(call[0]).includes("/cloudcasts/"),
			),
		).toBe(false);
	});

	it("does not sleep when Mixcloud 403 Retry-After exceeds the request budget", async () => {
		const fetchMock = vi.fn(async () => ({
			ok: false,
			status: 403,
			headers: {
				get: (name: string) => (name === "Retry-After" ? "452" : null),
			},
			json: async () => ({
				error: {
					message: "You have hit your rate limit. Retry after 452 seconds.",
					type: "RateLimitException",
					retry_after: 452,
				},
			}),
		}));
		vi.stubGlobal("fetch", fetchMock);

		const started = Date.now();
		await expect(findMixesForArtist(ARTIST, 5)).rejects.toThrow(
			/Mixcloud API error 403/,
		);
		expect(Date.now() - started).toBeLessThan(1000);
		expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
		expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(2);
	});

	it("retries Mixcloud once when 403 Retry-After fits in the request budget", async () => {
		let cloudcastCalls = 0;
		const fetchMock = vi.fn(async (input: FetchInput) => {
			const url = new URL(
				typeof input === "string"
					? input
					: input instanceof URL
						? input.href
						: input.url,
			);

			if (
				url.pathname === "/search/" &&
				url.searchParams.get("type") === "cloudcast"
			) {
				cloudcastCalls++;
				if (cloudcastCalls === 1) {
					return {
						ok: false,
						status: 403,
						headers: {
							get: (name: string) => (name === "Retry-After" ? "0" : null),
						},
						json: async () => ({
							error: { retry_after: 0, type: "RateLimitException" },
						}),
					};
				}
				return jsonResponse({
					data: [
						{
							key: MIX_KEY,
							url: MIX_URL,
							name: "Four Tet Essential Mix",
							play_count: 1200,
							audio_length: 3600,
							pictures: { large: "https://example.com/four-tet.jpg" },
						},
					],
				});
			}

			if (
				url.pathname === "/search/" &&
				url.searchParams.get("type") === "user"
			) {
				return jsonResponse({ data: [] });
			}

			throw new Error(`unexpected Mixcloud fetch: ${url.toString()}`);
		});
		vi.stubGlobal("fetch", fetchMock);

		const results = await findMixesForArtist(ARTIST, 5);

		expect(results).toHaveLength(1);
		expect(results[0]?.title).toBe("Four Tet Essential Mix");
		expect(cloudcastCalls).toBe(2);
	});

	it("keeps cloudcast hits when Mixcloud user search fails", async () => {
		const fetchMock = vi.fn(async (input: FetchInput) => {
			const url = new URL(
				typeof input === "string"
					? input
					: input instanceof URL
						? input.href
						: input.url,
			);

			if (
				url.pathname === "/search/" &&
				url.searchParams.get("type") === "cloudcast"
			) {
				return jsonResponse({
					data: [
						{
							key: MIX_KEY,
							url: MIX_URL,
							name: "Four Tet Essential Mix",
							play_count: 1200,
							audio_length: 3600,
							pictures: { large: "https://example.com/four-tet.jpg" },
						},
					],
				});
			}

			if (
				url.pathname === "/search/" &&
				url.searchParams.get("type") === "user"
			) {
				return {
					ok: false,
					status: 500,
					json: async () => ({}),
				};
			}

			throw new Error(`unexpected Mixcloud fetch: ${url.toString()}`);
		});
		vi.stubGlobal("fetch", fetchMock);

		const results = await findMixesForArtist(ARTIST, 5);

		expect(results).toHaveLength(1);
		expect(results[0]?.title).toBe("Four Tet Essential Mix");
		expect(results[0]?.source).toBe("search");
	});

	it("keeps cloudcast hits when matched user cloudcasts fail", async () => {
		const fetchMock = vi.fn(async (input: FetchInput) => {
			const url = new URL(
				typeof input === "string"
					? input
					: input instanceof URL
						? input.href
						: input.url,
			);

			if (
				url.pathname === "/search/" &&
				url.searchParams.get("type") === "cloudcast"
			) {
				return jsonResponse({
					data: [
						{
							key: MIX_KEY,
							url: MIX_URL,
							name: "Four Tet Essential Mix",
							play_count: 1200,
							audio_length: 3600,
							pictures: { large: "https://example.com/four-tet.jpg" },
						},
					],
				});
			}

			if (
				url.pathname === "/search/" &&
				url.searchParams.get("type") === "user"
			) {
				return jsonResponse({
					data: [{ name: "Four Tet", username: "fourtet", key: "/fourtet/" }],
				});
			}

			if (url.pathname === "/fourtet/cloudcasts/") {
				return {
					ok: false,
					status: 500,
					json: async () => ({}),
				};
			}

			throw new Error(`unexpected Mixcloud fetch: ${url.toString()}`);
		});
		vi.stubGlobal("fetch", fetchMock);

		const results = await findMixesForArtist(ARTIST, 5);

		expect(results).toHaveLength(1);
		expect(results[0]?.title).toBe("Four Tet Essential Mix");
	});
});
