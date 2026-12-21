import type { ArtifactCommentPlace } from "../../../shared/artifact-comment-batch";
import {
	ARTIFACT_COMMENT_EMPTY_TEXT_HASH,
	ARTIFACT_COMMENT_MAX_BODY_LENGTH,
	ARTIFACT_COMMENT_MAX_QUOTE_LENGTH,
	artifactAnchorExcerpt,
	artifactAnchorTextHash,
	artifactCommentAnchorKind,
	artifactCommentAnchorLabel,
	artifactCommentAuthorLabel,
	imageCommentAnchor,
	videoCommentAnchor,
	type ArtifactCommentAnchor,
	type ArtifactCommentThread,
} from "../../../shared/artifact-comments";
import type { LocalArtifactThread } from "../../stores/artifact-comments-store";
import { artifactCommentsKind } from "./ArtifactComments";
import { PICKED_ELEMENT_PREFIX } from "./comment-place-label";

/** The whole published page: a thread on text names it in its quote, not by an element of the page. */
const WHOLE_PAGE = { path: "body", tag: "body", textHash: ARTIFACT_COMMENT_EMPTY_TEXT_HASH } as const;
const isTable = (path: string) => /\.(csv|tsv)$/i.test(path);

/** A text file's published page draws each line as a span of one code block. */
const TEXT_LINE_PATH = "body>main:1>pre:1>code:1>span:";

/** The whole of a published file: a picture's page shows comments on the picture only, a video's at a moment only. */
function wholeFileAnchor(path: string, excerpt = ""): ArtifactCommentAnchor {
	switch (artifactCommentsKind(path)) {
		case "image": return imageCommentAnchor({ x: 0, y: 0, w: 1, h: 1 });
		case "video": return videoCommentAnchor(0);
		default: return { ...WHOLE_PAGE, excerpt };
	}
}

/** Blank at either end, by the link's measure too: it also counts U+0085 as blank. */
const EDGE_BLANK = /^[\s\u0085]+|[\s\u0085]+$/gu;

/** A selection as the link takes it: with no NUL, which the link refuses, and no blank at either end. */
function linkQuote(text: string): string {
	const kept = [...text.replaceAll("\0", "").replace(EDGE_BLANK, "")].slice(0, ARTIFACT_COMMENT_MAX_QUOTE_LENGTH);
	return kept.join("").replace(EDGE_BLANK, "");
}

function quoteAnchor(text: string): ArtifactCommentAnchor {
	const quote = linkQuote(text);
	return quote ? { ...WHOLE_PAGE, excerpt: artifactAnchorExcerpt(quote), quote } : { ...WHOLE_PAGE, excerpt: "" };
}

/** Text on the published page; a picture or video has none to point at. */
function textAnchor(path: string, text: string): ArtifactCommentAnchor {
	const kind = artifactCommentsKind(path);
	return kind === "image" || kind === "video" ? wholeFileAnchor(path) : quoteAnchor(text);
}

/** Where a thread started on the file goes on its published link. */
export async function publishedAnchor(place: ArtifactCommentPlace, path: string): Promise<ArtifactCommentAnchor> {
	switch (place.kind) {
		case "media": return place.anchor;
		case "selection": return textAnchor(path, place.quote);
		case "described": return wholeFileAnchor(path, artifactAnchorExcerpt(place.where));
		case "file": return wholeFileAnchor(path);
		case "line": {
			// A table's page draws rows, not lines: the row's text says where.
			if (isTable(path)) return place.code ? quoteAnchor(place.code) : wholeFileAnchor(path);
			// A page's or picture's source line is not on its published page: it goes on the whole of it.
			if (artifactCommentsKind(path) !== "text") return wholeFileAnchor(path);
			// A range is found by its first line, as the page's anchors are; the lines say how far it runs.
			const code = (place.code ?? "").split("\n")[0] ?? "";
			return {
				path: `${TEXT_LINE_PATH}${place.line}`, tag: "span", textHash: await artifactAnchorTextHash(code), excerpt: artifactAnchorExcerpt(code),
				kind: "lines", lines: { start: place.line, end: place.endLine ?? place.line },
			};
		}
	}
}

/** The text a place on a picture's or video's source points at. */
function sourceText(place: ArtifactCommentPlace): string | null {
	switch (place.kind) {
		case "selection": return place.quote;
		case "line": return place.code ?? null;
		case "described": return place.where;
		default: return null;
	}
}

// The quote is shortened, never the comment, to fit the body limit.
function withQuote(quote: string, comment: string): string {
	const block = (text: string) => `> ${text.replace(/\n/g, "\n> ")}\n\n`;
	const room = ARTIFACT_COMMENT_MAX_BODY_LENGTH - comment.length;
	if (block(quote).length <= room) return block(quote) + comment;
	let kept = quote;
	while (kept && block(`${kept}…`).length > room) kept = kept.slice(0, -Math.max(1, block(`${kept}…`).length - room)).trimEnd();
	return kept ? block(`${kept}…`) + comment : comment;
}

/**
 * A new thread on the published link: where it goes and its first comment.
 * A picture's or video's page shows comments only on the picture or a moment,
 * and a page's source lines are not on the page, so a comment on source goes on
 * the whole file, quoting the source in its comment.
 */
export async function publishedThreadFor(place: ArtifactCommentPlace, path: string, body: string): Promise<{ anchor: ArtifactCommentAnchor; body: string }> {
	const anchor = await publishedAnchor(place, path);
	const kind = artifactCommentsKind(path);
	const source = kind === "image" || kind === "video" || (place.kind === "line" && (kind === "markdown" || kind === "html"));
	const quoted = source ? sourceText(place)?.trim() : undefined;
	return { anchor, body: quoted ? withQuote(quoted, body) : body };
}

/** Where a published thread is on the file; null for a kind this app does not know. Text without a quote is found by its excerpt. */
export function publishedPlace(anchor: ArtifactCommentAnchor): ArtifactCommentPlace | null {
	const kind = artifactCommentAnchorKind(anchor);
	if (kind === null) return null;
	if (kind === "image" || kind === "video") return { kind: "media", anchor };
	if (kind === "lines") {
		if (!anchor.lines) return null;
		if (anchor.tag === "tr") return { kind: "described", where: artifactCommentAnchorLabel(anchor) ?? "" };
		const { start, end } = anchor.lines;
		return { kind: "line", line: start, ...(end > start ? { endLine: end } : {}), ...(anchor.excerpt ? { code: anchor.excerpt } : {}) };
	}
	if (anchor.quote) return { kind: "selection", quote: anchor.quote };
	if (anchor.excerpt.startsWith(PICKED_ELEMENT_PREFIX)) return { kind: "described", where: anchor.excerpt };
	if (anchor.excerpt) return { kind: "selection", quote: anchor.excerpt };
	return anchor.path === WHOLE_PAGE.path ? { kind: "file" } : { kind: "described", where: `${PICKED_ELEMENT_PREFIX}${anchor.tag}` };
}

/** A published thread as the file's thread views draw it, each comment with its author. */
export function publishedThreadAsLocal(thread: ArtifactCommentThread): LocalArtifactThread | null {
	const place = publishedPlace(thread.anchor);
	if (!place || thread.comments.length === 0) return null;
	return {
		id: thread.id,
		place,
		createdAt: thread.createdAt,
		...(thread.status === "resolved" ? { resolvedAt: thread.resolvedAt ?? thread.updatedAt } : {}),
		comments: thread.comments.map((comment) => ({
			id: comment.id, body: comment.deleted ? "" : comment.body, createdAt: comment.createdAt, author: artifactCommentAuthorLabel(comment.author),
			...(comment.editedAt ? { editedAt: comment.editedAt } : {}),
		})),
	};
}
