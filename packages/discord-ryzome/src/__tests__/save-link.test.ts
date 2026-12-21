import { describe, expect, it } from "vitest";
import { classifyLink } from "../save-link.js";

describe("classifyLink", () => {
	it("stores an ordinary address as a website", () => {
		expect(classifyLink("  https://example.com/a?b=c ")).toEqual({
			kind: "website",
			url: "https://example.com/a?b=c",
			title: "example.com/a",
		});
	});

	it.each([
		[
			"https://www.example.com/news/2026/city-budget/?utm_source=x&token=made-up#part",
			"example.com/news/2026/city-budget",
		],
		["https://example.com", "example.com"],
		[
			`https://example.com/${"a".repeat(200)}`,
			`example.com/${"a".repeat(87)}…`,
		],
	])(
		"titles %s with its site and path, and nothing from the query",
		(link, title) => {
			expect(classifyLink(link)).toMatchObject({ kind: "website", title });
		},
	);

	it.each([
		"https://www.youtube.com/watch?v=abcdefghijk",
		"https://youtube.com/watch?v=abcdefghijk&t=30",
		"https://m.youtube.com/shorts/abcdefghijk",
		"https://youtu.be/abcdefghijk?si=x",
	])("stores %s as a YouTube video", (link) => {
		expect(classifyLink(link)).toEqual({
			kind: "youtube",
			videoId: "abcdefghijk",
			title: "YouTube video abcdefghijk",
		});
	});

	it("does not treat a look-alike host as YouTube", () => {
		expect(
			classifyLink("https://youtube.com.example/watch?v=abcdefghijk"),
		).toMatchObject({ kind: "website" });
	});

	it.each([
		"javascript:alert(1)",
		"file:///etc/passwd",
		"ftp://example.com/file",
		"data:text/html,hello",
		"example.com/no-scheme",
		"https://user:password@example.com/",
		`https://example.com/${"x".repeat(2000)}`,
		"",
	])("refuses %s", (text) => {
		expect(classifyLink(text)).toBeUndefined();
	});

	it.each([
		"http://127.0.0.1/admin",
		"http://2130706433/",
		"http://0x7f.1/",
		"https://192.168.1.10:8443/router",
		"http://[::1]/",
		"http://[fd00::1]:3000/",
		"http://localhost:3000/",
		"http://localhost./",
		"https://intranet/wiki",
	])(
		"refuses %s, an address or a name that is not on the public web",
		(text) => {
			expect(classifyLink(text)).toBeUndefined();
		},
	);

	it("still takes a public name written with a closing dot", () => {
		expect(classifyLink("https://example.com./report")).toMatchObject({
			kind: "website",
		});
	});
});
