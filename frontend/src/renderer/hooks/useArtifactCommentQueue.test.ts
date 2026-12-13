import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { artifactCommentsKey, useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { provideLiveArtifactMessages } from "../components/chat/ArtifactNotesCards";
import { useArtifactCommentQueue } from "./useArtifactCommentQueue";

describe("useArtifactCommentQueue", () => {
	afterEach(() => {
		useArtifactCommentsStore.setState({ pending: {}, sending: [] });
		window.localStorage.removeItem("ao.artifactComments.carried");
	});

	it("keeps a note a message awaiting its outcome carried as it was, and adds the change as a new note", () => {
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "selection", quote: "Ship on Friday." }, "Say which Friday"));
		const [held] = result.current.comments;
		window.localStorage.setItem("ao.artifactComments.carried", JSON.stringify({ "msg-1": { sessionId: "sess-q", typed: "", carried: { ids: [held!.id], text: "x" } } }));

		act(() => result.current.update(held!.id, "Friday the 12th"));
		const comments = useArtifactCommentsStore.getState().pending[artifactCommentsKey("sess-q", "plan.md")]!.comments;
		expect(comments.map((comment) => comment.feedback)).toEqual(["Say which Friday", "Friday the 12th"]);
		expect(comments[1]!.place).toEqual({ kind: "selection", quote: "Ship on Friday." });
	});

	it("changes a note no message holds in place", () => {
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "file" }, "Shorter"));
		act(() => result.current.update(result.current.comments[0]!.id, "Much shorter"));
		expect(result.current.comments.map((comment) => comment.feedback)).toEqual(["Much shorter"]);
	});

	it("changes a note in place once the session's chat no longer keeps the message that carried it", () => {
		const { result } = renderHook(() => useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sessionId: "sess-q" }));
		act(() => result.current.addAt({ kind: "file" }, "Rename"));
		const [note] = result.current.comments;
		window.localStorage.setItem("ao.artifactComments.carried", JSON.stringify({ "msg-gone": { sessionId: "sess-q", typed: "", carried: { ids: [note!.id], text: "x" } } }));
		const stop = provideLiveArtifactMessages("sess-q", undefined, () => new Set());
		try {
			act(() => result.current.update(note!.id, "Rename to Impact"));
		} finally {
			stop();
		}
		expect(result.current.comments.map((comment) => comment.feedback)).toEqual(["Rename to Impact"]);
	});
});
