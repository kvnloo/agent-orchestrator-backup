import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { imageCommentAnchor, type ArtifactCommentThread } from "../../../shared/artifact-comments";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import type { WorkspaceSession } from "../../types/workspace";
import { publishedCommentPlace, usePublishedCommentChat } from "./published-comment-chat";

const element = { path: "body>h2:1", tag: "h2", textHash: "0123456789abcdef", excerpt: "What happened" };
const thread = {
	id: "t1", version: 1, status: "open", anchor: element, createdAt: "", updatedAt: "", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0,
	comments: [
		{ id: "c1", threadId: "t1", author: { id: "u1", name: "Alex" }, clientId: "c1", body: "Rename to Impact.", createdAt: "", editedAt: null, deleted: false },
		{ id: "c2", threadId: "t1", author: { id: "u2", name: "Sam" }, clientId: "c2", body: "Or Outcome.", createdAt: "", editedAt: null, deleted: false },
	],
} as unknown as ArtifactCommentThread;
const target = { session: { id: "sess-1" } as WorkspaceSession, path: "page.html", name: "page.html" };

describe("published comments in chat", () => {
	afterEach(() => useArtifactCommentsStore.setState({ pending: {}, sending: [] }));

	it("tells the agent where a published comment is", () => {
		expect(publishedCommentPlace(element)).toEqual({ kind: "selection", quote: "What happened" });
		const picture = imageCommentAnchor({ x: 0.1, y: 0.1, w: 0, h: 0 });
		expect(publishedCommentPlace(picture)).toEqual({ kind: "media", anchor: picture });
		expect(publishedCommentPlace({ ...element, excerpt: " " })).toEqual({ kind: "file" });
	});

	it("puts one comment in the chat box, once, and tags it In chat while it waits there", () => {
		const { result } = renderHook(() => usePublishedCommentChat(target, [thread]));
		act(() => result.current!.addToChat("t1", "c2"));
		act(() => result.current!.addToChat("t1", "c2"));
		const notes = useArtifactCommentsStore.getState().pending[artifactCommentsKey("sess-1", "page.html")]!.comments;
		expect(notes.map((note) => [note.feedback, note.place, note.commentId])).toEqual([["Or Outcome.", { kind: "selection", quote: "What happened" }, "c2"]]);
		expect(result.current!.inChat("c2")).toBe(true);
		expect(result.current!.inChat("c1")).toBe(false);
	});

	it("offers no chat without the session that made the file", () => {
		expect(renderHook(() => usePublishedCommentChat(undefined, [thread])).result.current).toBeNull();
	});
});
