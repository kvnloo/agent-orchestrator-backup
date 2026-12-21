import { describe, expect, it } from "vitest";
import type { ArtifactCommentPlace } from "../../../shared/artifact-comment-batch";
import { imageCommentAnchor, isArtifactCommentAnchor, videoCommentAnchor, type ArtifactCommentThread } from "../../../shared/artifact-comments";
import { publishedAnchor, publishedPlace, publishedThreadAsLocal, publishedThreadFor } from "./published-threads";

describe("published threads", () => {
	it.each<[string, ArtifactCommentPlace, string]>([
		["selected text", { kind: "selection", quote: "Ship on Friday." }, "plan.md"],
		["a code line", { kind: "line", line: 3, code: "const a = 1;" }, "main.ts"],
		["code lines", { kind: "line", line: 3, endLine: 5, code: "const a = 1;" }, "main.ts"],
		["a picked element", { kind: "described", where: "the picked img" }, "page.html"],
		["the whole file", { kind: "file" }, "plan.md"],
		["a box on a picture", { kind: "media", anchor: imageCommentAnchor({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 }) }, "shot.png"],
	])("finds %s on the file again from its anchor on the link", async (_what, place, path) => {
		const anchor = await publishedAnchor(place, path);
		expect(isArtifactCommentAnchor(anchor)).toBe(true);
		expect(publishedPlace(anchor)).toEqual(place);
	});

	it("keeps a selection's quote as the link takes it: no NUL, and nothing blank to the link at either end", async () => {
		const anchor = await publishedAnchor({ kind: "selection", quote: "\u0085 Ship\0 on Friday. \u0085" }, "plan.md");
		expect(anchor).toMatchObject({ quote: "Ship on Friday.", excerpt: "Ship on Friday." });
		expect(isArtifactCommentAnchor(anchor)).toBe(true);
		const blank = await publishedAnchor({ kind: "selection", quote: "\u0085\0\u0085" }, "plan.md");
		expect(blank.quote).toBeUndefined();
		expect(isArtifactCommentAnchor(blank)).toBe(true);
		expect(isArtifactCommentAnchor({ ...anchor, quote: "\u0085" })).toBe(false);
		expect(isArtifactCommentAnchor({ ...anchor, quote: "a\0b" })).toBe(false);
	});

	it("finds a range of lines by its first line, as the page's anchors are", async () => {
		const anchor = await publishedAnchor({ kind: "line", line: 3, endLine: 5, code: "const a = 1;\nconst b = 2;\nconst c = 3;" }, "main.ts");
		expect(anchor).toEqual(await publishedAnchor({ kind: "line", line: 3, endLine: 5, code: "const a = 1;" }, "main.ts"));
		expect(publishedPlace(anchor)).toEqual({ kind: "line", line: 3, endLine: 5, code: "const a = 1;" });
	});

	it("puts a whole picture or video where its page shows comments", async () => {
		expect(await publishedAnchor({ kind: "file" }, "shot.png")).toEqual(imageCommentAnchor({ x: 0, y: 0, w: 1, h: 1 }));
		expect(await publishedAnchor({ kind: "file" }, "demo.mp4")).toEqual(videoCommentAnchor(0));
	});

	it("puts a table's row on its text, and quotes a picture's source in the comment", async () => {
		const row = await publishedAnchor({ kind: "line", line: 4, code: "Bob,42" }, "people.csv");
		expect(publishedPlace(row)).toEqual({ kind: "selection", quote: "Bob,42" });
		expect(await publishedThreadFor({ kind: "line", line: 2, code: "<rect/>" }, "chart.svg", "Wider")).toEqual({
			anchor: imageCommentAnchor({ x: 0, y: 0, w: 1, h: 1 }),
			body: "> <rect/>\n\nWider",
		});
	});

	it("puts a comment on a page's source line on the whole page, quoting the line in the comment", async () => {
		for (const path of ["page.html", "plan.md"]) {
			expect(await publishedThreadFor({ kind: "line", line: 12, code: "<div class=\"hero\">" }, path, "Too tall")).toEqual({
				anchor: { path: "body", tag: "body", textHash: "e3b0c44298fc1c14", excerpt: "" },
				body: "> <div class=\"hero\">\n\nToo tall",
			});
		}
	});

	it("finds an older thread with no quote by its excerpt, and an element with neither by what it is", () => {
		const base = { path: "body>main:1>p:2", tag: "p", textHash: "000000000000000a" };
		expect(publishedPlace({ ...base, excerpt: "Ship on Friday." })).toEqual({ kind: "selection", quote: "Ship on Friday." });
		expect(publishedPlace({ ...base, excerpt: "" })).toEqual({ kind: "described", where: "the picked p" });
		expect(publishedPlace({ ...base, excerpt: "", kind: "unknown-kind" } as never)).toBeNull();
	});

	it("draws a published thread with each comment's author, a deleted one empty, and resolved as resolved", () => {
		const thread = {
			id: "t1", version: 1, status: "resolved", anchor: { path: "body", tag: "body", textHash: "e3b0c44298fc1c14", excerpt: "" },
			createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T01:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0,
			comments: [
				{ id: "c1", threadId: "t1", clientId: "k1", author: { id: "sam", name: "Sam" }, body: "Tighten it", createdAt: "2026-12-21T00:00:00Z", editedAt: null, deleted: false },
				{ id: "c2", threadId: "t1", clientId: "k2", author: { id: "ana", name: "Ana" }, body: "gone", createdAt: "2026-12-21T00:30:00Z", editedAt: null, deleted: true },
			],
		} as unknown as ArtifactCommentThread;
		const local = publishedThreadAsLocal(thread);
		expect(local?.place).toEqual({ kind: "file" });
		expect(local?.resolvedAt).toBe("2026-12-21T01:00:00Z");
		expect(local?.comments.map((comment) => [comment.author, comment.body])).toEqual([["Sam", "Tighten it"], ["Ana", ""]]);
	});
});
