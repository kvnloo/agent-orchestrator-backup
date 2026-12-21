import { describe, expect, it } from "vitest";
import { artifactAnchorExcerpt, artifactCommentLength, editArtifactBodyQuote, readArtifactBodyQuote, writeArtifactBodyQuote, type ArtifactCommentAnchor } from "./artifact-comments";

const page = (quote?: string, excerpt = artifactAnchorExcerpt(quote ?? "")): ArtifactCommentAnchor => ({ path: "body", tag: "body", textHash: "e3b0c44298fc1c14", excerpt, ...(quote ? { quote } : {}) });

describe("the place quoted in a comment's body", () => {
	it.each(["Ship on Friday.", "First line\n\nThird line", "> already quoted", "ends with …"])("writes %j in one form and reads it back", (quote) => {
		const body = writeArtifactBodyQuote(quote, "Which one?");
		expect(body).toBe(`> ${quote.replaceAll("\n", "\n> ")}\n\nWhich one?`);
		expect(readArtifactBodyQuote(page(quote), body)).toEqual({ quote, comment: "Which one?" });
		// An older version's anchor has lost its quote: the body still has all of it.
		expect(readArtifactBodyQuote({ ...page(quote), quote: undefined }, body)).toEqual({ quote, comment: "Which one?" });
	});

	it("leaves a quote someone typed in their comment", () => {
		const typed = "> Ship on Monday.\n\nNot this?";
		expect(readArtifactBodyQuote(page("Ship on Friday."), typed)).toBeNull();
		expect(readArtifactBodyQuote(page(), typed)).toBeNull();
		// The same text typed again below the place's own quote stays.
		const twice = writeArtifactBodyQuote("Ship on Friday.", "> Ship on Friday.\n\nWhy?");
		expect(readArtifactBodyQuote(page("Ship on Friday."), twice)?.comment).toBe("> Ship on Friday.\n\nWhy?");
		// On an element the page points at, nothing was written for it.
		expect(readArtifactBodyQuote({ ...page(undefined, "Ship on Friday."), path: "body>p:1", tag: "p" }, "> Ship on Friday.\n\nWhy?")).toBeNull();
		// Only the start of the anchor's text is not its quote.
		expect(readArtifactBodyQuote(page("Ship on Friday."), "> Ship…\n\nWhy?")).toBeNull();
	});

	it("reads what an earlier app wrote, whose excerpt was cut before its whitespace was collapsed", () => {
		const text = `Ship  on\nFriday ${"after the notes are reviewed ".repeat(8)}`.trim();
		const body = `> ${text.replace(/\n/g, "\n> ")}\n\nWhich one?`;
		expect(readArtifactBodyQuote(page(undefined, text.slice(0, 120)), body)).toEqual({ quote: text, comment: "Which one?" });
		const emoji = `${"x".repeat(119)}😀 and more`;
		expect(readArtifactBodyQuote(page(undefined, `${"x".repeat(119)}\uFFFD`), `> ${emoji}\n\nWhich one?`)?.comment).toBe("Which one?");
	});

	it("fits the limit in characters as the server counts them, cutting the quote and never the comment", () => {
		// 4,900 characters, 5,000 UTF-16 units: the quote still fits.
		const wide = "x".repeat(4800) + "😀".repeat(100);
		expect(writeArtifactBodyQuote("<rect/>", wide)).toBe(`> <rect/>\n\n${wide}`);

		const quote = "😀 word\n".repeat(150).trim();
		for (const comment of ["y".repeat(4950), `${"y".repeat(4900)}😀`]) {
			const body = writeArtifactBodyQuote(quote, comment);
			expect(artifactCommentLength(body)).toBeLessThanOrEqual(5000);
			expect(body.endsWith(`…\n\n${comment}`)).toBe(true);
			expect(readArtifactBodyQuote(page(quote), body)).toEqual({ quote, comment });
			expect(readArtifactBodyQuote({ ...page(quote), quote: undefined }, body)?.comment).toBe(comment);
		}
		expect(writeArtifactBodyQuote(quote, "y".repeat(5000))).toBe("y".repeat(5000));
	});

	it("keeps the quote when its comment is edited, and adds none to a body that had none", () => {
		const anchor = page("Ship on Friday.");
		const body = writeArtifactBodyQuote("Ship on Friday.", "Which one?");
		expect(editArtifactBodyQuote(anchor, body, "Which week?")).toBe("> Ship on Friday.\n\nWhich week?");
		expect(editArtifactBodyQuote({ ...anchor, quote: undefined }, body, "Which week?")).toBe("> Ship on Friday.\n\nWhich week?");
		expect(editArtifactBodyQuote(page(undefined, "Shorten the intro"), "Shorten the intro", "Shorten it")).toBe("Shorten it");
		// Only the whole page's anchor has its place in the body: another's would show it in the comment.
		expect(editArtifactBodyQuote({ ...anchor, path: "body>p:1", tag: "p" }, "Which one?", "Which week?")).toBe("Which week?");
		expect(editArtifactBodyQuote({ ...anchor, kind: "lines", lines: { start: 1, end: 1 } } as ArtifactCommentAnchor, "Which one?", "Which week?")).toBe("Which week?");
		// Left out for room before, it is back once there is room.
		expect(editArtifactBodyQuote(anchor, "y".repeat(5000), "Shorter")).toBe("> Ship on Friday.\n\nShorter");
	});
});
