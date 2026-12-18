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
});
