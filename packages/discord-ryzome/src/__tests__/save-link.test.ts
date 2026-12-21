import { describe, expect, it } from "vitest";
import { classifyLink } from "../save-link.js";

describe("classifyLink", () => {
	it("stores an ordinary address as a website", () => {
		expect(classifyLink("  https://example.com/a?b=c ")).toEqual({
			kind: "website",
			url: "https://example.com/a?b=c",
		});
	});

	it.each([
		"https://www.youtube.com/watch?v=abcdefghijk",
		"https://youtube.com/watch?v=abcdefghijk&t=30",
		"https://m.youtube.com/shorts/abcdefghijk",
		"https://youtu.be/abcdefghijk?si=x",
	])("stores %s as a YouTube video", (link) => {
		expect(classifyLink(link)).toEqual({
			kind: "youtube",
			videoId: "abcdefghijk",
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
});
