import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { artifactCommentsKey, queuedCommentIds, useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { settleCarriedArtifactComments, takeSessionArtifactComments } from "../components/chat/ArtifactNotesCards";
import { useArtifactCommentQueue } from "./useArtifactCommentQueue";

const key = artifactCommentsKey("sess-q", "plan.md");
const artifact = () => useArtifactCommentsStore.getState().pending[key];

describe("useArtifactCommentQueue", () => {
	afterEach(() => {
		useArtifactCommentsStore.setState({ pending: {}, sending: [] });
		window.localStorage.removeItem("ao.artifactComments.carried");
	});

	it("leaves a note on the file as a thread, and puts nothing in the chat box", () => {
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "selection", quote: "Ship on Friday." }, "  Say which Friday "));
		expect(result.current.comments.map((pin) => [pin.place, pin.feedback])).toEqual([[{ kind: "selection", quote: "Ship on Friday." }, "Say which Friday"]]);
		expect(artifact()?.threads?.[0]?.comments.map((comment) => comment.body)).toEqual(["Say which Friday"]);
		expect(artifact()?.comments).toEqual([]);
	});

	it("adds a note to the file and the chat box at once, and keeps the thread, ready to add again, once its message is sent", () => {
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "file" }, "Shorter", true));
		const [thread] = artifact()!.threads!;
		expect(artifact()!.comments.map((note) => [note.threadId, note.feedback])).toEqual([[thread!.id, "Shorter"]]);
		expect(queuedCommentIds(artifact()).has(thread!.comments[0]!.id)).toBe(true);
		// A second Add to chat of the same thread adds nothing.
		act(() => useArtifactCommentsStore.getState().addThreadToChat(key, thread!.id));
		expect(artifact()!.comments).toHaveLength(1);

		const carried = takeSessionArtifactComments("sess-q", undefined, "Please fix")!;
		act(() => settleCarriedArtifactComments(carried));
		expect(artifact()!.comments).toEqual([]);
		expect(result.current.comments).toHaveLength(1);
		expect(queuedCommentIds(artifact()).size).toBe(0);
		// Sent, it goes to the chat box again.
		act(() => useArtifactCommentsStore.getState().addThreadToChat(key, thread!.id));
		expect(artifact()!.comments.map((note) => [note.threadId, note.feedback])).toEqual([[thread!.id, "Shorter"]]);
	});

	it("keeps a thread's note in the chat box in step with the thread", () => {
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "selection", quote: "Intro" }, "Shorter"));
		const threadId = artifact()!.threads![0]!.id;
		const first = artifact()!.threads![0]!.comments[0]!.id;
		const store = useArtifactCommentsStore.getState();
		act(() => store.addThreadToChat(key, threadId));
		act(() => store.replyThread(key, threadId, "And friendlier"));
		expect(artifact()!.comments[0]!.feedback).toBe("Shorter\n\nAnd friendlier");
		act(() => store.editThreadComment(key, threadId, first, "Much shorter"));
		expect(artifact()!.comments[0]!.feedback).toBe("Much shorter\n\nAnd friendlier");
		// Removing the note from the chat box leaves the thread, no longer in chat.
		act(() => store.remove(key, artifact()!.comments[0]!.id));
		expect(queuedCommentIds(artifact()).size).toBe(0);
		expect(result.current.comments).toHaveLength(1);
		// Deleting the thread takes its note in the chat box with it.
		act(() => store.addThreadToChat(key, threadId, first));
		expect(artifact()!.comments.map((note) => note.feedback)).toEqual(["Much shorter"]);
		act(() => store.deleteThreadComment(key, threadId, first));
		expect(artifact()).toBeUndefined();
	});

	it("takes a resolved thread's pin off the file, and puts it back when reopened", () => {
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "file" }, "Rename"));
		const threadId = artifact()!.threads![0]!.id;
		act(() => useArtifactCommentsStore.getState().setThreadResolved(key, threadId, true));
		expect(result.current.comments).toEqual([]);
		expect(result.current.threads).toHaveLength(1);
		act(() => useArtifactCommentsStore.getState().setThreadResolved(key, threadId, false));
		expect(result.current.comments).toHaveLength(1);
	});
});
