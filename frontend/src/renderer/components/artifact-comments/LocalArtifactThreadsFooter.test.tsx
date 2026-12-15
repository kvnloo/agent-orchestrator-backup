import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { TooltipProvider } from "../ui/tooltip";
import { LocalArtifactThreadsFooter } from "./LocalArtifactThreadsFooter";

const key = artifactCommentsKey("sess-1", "plan.md");
const owner = { sessionId: "sess-1", path: "plan.md", name: "plan.md" };

function Footer({ send }: { send: (message: string) => Promise<void> }) {
	const queue = useArtifactCommentQueue({ name: "plan.md", path: "plan.md", sessionId: "sess-1" });
	return <TooltipProvider><LocalArtifactThreadsFooter queue={queue} sendMessage={send} /></TooltipProvider>;
}

describe("LocalArtifactThreadsFooter", () => {
	afterEach(() => useArtifactCommentsStore.setState({ pending: {}, sending: [] }));

	it("sends this file's open threads in chat at once, and keeps them on the file", async () => {
		const store = useArtifactCommentsStore.getState();
		store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.addThread(key, owner, { place: { kind: "file" }, body: "Add a summary" });
		store.addThread(artifactCommentsKey("sess-1", "other.md"), { ...owner, path: "other.md", name: "other.md" }, { place: { kind: "file" }, body: "Elsewhere" });
		const send = vi.fn(async (_message: string) => {});
		render(<Footer send={send} />);

		await userEvent.click(screen.getByRole("button", { name: "Send 2 in chat" }));
		await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Sent"));
		expect(send).toHaveBeenCalledOnce();
		expect(send.mock.calls[0]![0]).toContain("Tighten it");
		expect(send.mock.calls[0]![0]).toContain("Add a summary");
		expect(send.mock.calls[0]![0]).not.toContain("Elsewhere");
		const state = useArtifactCommentsStore.getState();
		expect(state.pending[key]?.comments ?? []).toEqual([]);
		expect(state.pending[key]?.threads).toHaveLength(2);
	});

	it("keeps the notes in the chat box and says why when the send fails", async () => {
		useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		render(<Footer send={async () => { throw new Error("Agent is offline"); }} />);

		await userEvent.click(screen.getByRole("button", { name: "Send 1 in chat" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Agent is offline");
		const state = useArtifactCommentsStore.getState();
		expect(state.pending[key]?.comments.map((note) => note.feedback)).toEqual(["Tighten it"]);
		expect(state.sending).toEqual([]);
	});
});
