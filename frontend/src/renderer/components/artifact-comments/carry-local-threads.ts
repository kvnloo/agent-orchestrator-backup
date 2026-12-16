import type { ArtifactCommentPlace } from "../../../shared/artifact-comment-batch";
import {
	ARTIFACT_COMMENT_EMPTY_TEXT_HASH,
	ARTIFACT_COMMENT_MAX_BODY_LENGTH,
	ARTIFACT_COMMENT_MAX_EXCERPT_LENGTH,
	type ArtifactCommentAnchor,
} from "../../../shared/artifact-comments";
import type { CloudCpClient } from "../../lib/cloud-cp";
import { useArtifactCommentsStore, type LocalArtifactThread } from "../../stores/artifact-comments-store";

/** The whole published page: where a thread goes when its place has no element on the page yet. */
const WHOLE_PAGE = { path: "body", tag: "body", textHash: ARTIFACT_COMMENT_EMPTY_TEXT_HASH } as const;

/** The text a place points at, as the first comment quotes it on the whole page. */
function placeText(place: ArtifactCommentPlace): string | null {
	switch (place.kind) {
		case "selection": return place.quote;
		case "line": return place.code ?? null;
		case "described": return place.where;
		default: return null;
	}
}

/**
 * Where a thread left on an unpublished file goes on its published page. A
 * point or box on an image or video keeps its place exactly. A comment on
 * text, a line or an element has no element on the published page to name
 * until it is rendered there, so it goes on the whole page and its first
 * comment quotes what it was on. A pin with no comment, which a link does
 * not take, says `emptyText` there instead.
 */
export function publishedThreadStart(thread: LocalArtifactThread, emptyText: string): { anchor: ArtifactCommentAnchor; body: string } {
	const first = thread.comments[0]?.body.trim() || emptyText;
	if (thread.place.kind === "media") return { anchor: thread.place.anchor, body: first };
	const quoted = placeText(thread.place)?.trim();
	const excerpt = (quoted ?? first).slice(0, ARTIFACT_COMMENT_MAX_EXCERPT_LENGTH);
	return { anchor: { ...WHOLE_PAGE, excerpt }, body: quoted ? withQuote(quoted, first) : first };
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
 * Puts an unpublished file's open threads on its new published link, each
 * with its replies, and takes every one that made it off this computer. A
 * thread that fails stays here. Retries are safe: each write carries an id
 * made from the thread's own, so the server keeps one copy.
 */
export async function carryLocalThreads(client: CloudCpClient, linkId: string, key: string, emptyText: string): Promise<{ carried: number; failed: number }> {
	const threads = (useArtifactCommentsStore.getState().pending[key]?.threads ?? []).filter((thread) => !thread.resolvedAt);
	if (threads.length === 0) return { carried: 0, failed: 0 };
	const listed = await client.listArtifactShareComments(linkId);
	const version = listed.notModified ? 1 : listed.snapshot.version;
	let carried = 0;
	let failed = 0;
	for (const thread of threads) {
		try {
			const { anchor, body } = publishedThreadStart(thread, emptyText);
			const created = await client.createArtifactShareThread(linkId, { version, anchor, body, clientId: thread.id });
			for (const reply of thread.comments.slice(1)) {
				await client.replyArtifactShareThread(linkId, created.id, { body: reply.body, clientId: reply.id });
			}
			// Edited or replied to while it went: kept here, so that change is not lost.
			const now = useArtifactCommentsStore.getState().pending[key]?.threads?.find((item) => item.id === thread.id);
			if (now && now !== thread) {
				failed += 1;
				continue;
			}
			useArtifactCommentsStore.getState().deleteThread(key, thread.id);
			carried += 1;
		} catch {
			failed += 1;
		}
	}
	return { carried, failed };
}
