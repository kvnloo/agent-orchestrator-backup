import type { ArtifactCommentPlace } from "../../../shared/artifact-comment-batch";
import {
	ARTIFACT_COMMENT_EMPTY_TEXT_HASH,
	ARTIFACT_COMMENT_MAX_BODY_LENGTH,
	ARTIFACT_COMMENT_MAX_EXCERPT_LENGTH,
	type ArtifactCommentAnchor,
} from "../../../shared/artifact-comments";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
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

/** A comment's id for one version of the page: the same on every retry, its own on each version. */
async function versionClientId(id: string, version: number): Promise<string> {
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(`${id}\u0000${version}`)));
	hash[6] = (hash[6]! & 0x0f) | 0x50;
	hash[8] = (hash[8]! & 0x3f) | 0x80;
	const hex = [...hash.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Puts an unpublished file's open threads on its new published link, each
 * with its replies, and takes every one that made it off this computer (its
 * note waiting in the chat box stays, to go to the agent still). A
 * thread that fails stays here. Retries are safe: each write carries an id
 * made from the thread's own and the page version, so the server keeps one
 * copy on each version, and text edited here since an earlier try replaces
 * what that try left.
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
			const created = await client.createArtifactShareThread(linkId, { version, anchor, body, clientId: await versionClientId(thread.id, version) });
			if (created.version !== version) throw new AoError("ARTIFACT_THREAD_OTHER_VERSION", "The thread is on another version.");
			// A retry gets back what an earlier try made: text edited here since then is brought over.
			const root = created.comments[0];
			if (root && root.body.trim() !== body.trim()) await client.editArtifactShareComment(linkId, root.id, { body });
			for (const reply of thread.comments.slice(1)) {
				const made = await client.replyArtifactShareThread(linkId, created.id, { body: reply.body, clientId: await versionClientId(reply.id, version) });
				if (made.body.trim() !== reply.body.trim()) await client.editArtifactShareComment(linkId, made.id, { body: reply.body });
			}
			// Edited or replied to while it went: kept here, so that change is not lost.
			const now = useArtifactCommentsStore.getState().pending[key]?.threads?.find((item) => item.id === thread.id);
			if (now && now !== thread) {
				failed += 1;
				continue;
			}
			useArtifactCommentsStore.getState().removeThreadKeepingNotes(key, thread.id);
			carried += 1;
		} catch {
			failed += 1;
		}
	}
	return { carried, failed };
}
