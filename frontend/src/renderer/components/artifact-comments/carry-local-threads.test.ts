import { afterEach, describe, expect, it, vi } from "vitest";
import { imageCommentAnchor } from "../../../shared/artifact-comments";
import type { CloudCpClient } from "../../lib/cloud-cp";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { carryLocalThreads, publishedThreadStart } from "./carry-local-threads";

const key = artifactCommentsKey("sess-1", "plan.md");
const owner = { sessionId: "sess-1", path: "plan.md", name: "plan.md" };
const EMPTY = "(comment on this point)";

function fakeClient(failOn?: string) {
	let made = 0;
	const createArtifactShareThread = vi.fn(async (_link: string, body: { body: string }) => {
		if (failOn && body.body.includes(failOn)) throw new Error("refused");
		made += 1;
		return { id: `t${made}` };
	});
	const replyArtifactShareThread = vi.fn(async () => ({ id: "r" }));
	const client = {
		listArtifactShareComments: vi.fn(async () => ({ notModified: false, etag: null, snapshot: { version: 4, threads: [] } })),
		createArtifactShareThread,
		replyArtifactShareThread,
	} as unknown as CloudCpClient;
	return { client, createArtifactShareThread, replyArtifactShareThread };
}

describe("carryLocalThreads", () => {
	afterEach(() => useArtifactCommentsStore.setState({ pending: {}, sending: [] }));

	it("keeps an image box's place, and puts a comment on text on the whole page quoting it", () => {
		const anchor = imageCommentAnchor({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 });
		const media = { id: "a", createdAt: "", place: { kind: "media" as const, anchor }, comments: [{ id: "c", body: "Crop", createdAt: "" }] };
		expect(publishedThreadStart(media, EMPTY)).toEqual({ anchor, body: "Crop" });
		// A pin with no comment, only replies, still makes a thread on the link.
		expect(publishedThreadStart({ ...media, comments: [{ id: "c", body: " ", createdAt: "" }] }, EMPTY)).toEqual({ anchor, body: EMPTY });
		const text = { id: "b", createdAt: "", place: { kind: "selection" as const, quote: "Ship on Friday." }, comments: [{ id: "c", body: "Which Friday?", createdAt: "" }] };
		expect(publishedThreadStart(text, EMPTY)).toEqual({
			anchor: { path: "body", tag: "body", textHash: "e3b0c44298fc1c14", excerpt: "Ship on Friday." },
			body: "> Ship on Friday.\n\nWhich Friday?",
		});
	});

	it("puts each open thread and its replies on the link's version, and takes them off this computer", async () => {
		const store = useArtifactCommentsStore.getState();
		const first = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		store.replyThread(key, first, "And the intro");
		const resolved = store.addThread(key, owner, { place: { kind: "file" }, body: "Done already" });
		store.setThreadResolved(key, resolved, true);
		const { client, createArtifactShareThread, replyArtifactShareThread } = fakeClient();

		expect(await carryLocalThreads(client, "link-1", key, EMPTY)).toEqual({ carried: 1, failed: 0 });
		expect(createArtifactShareThread).toHaveBeenCalledExactlyOnceWith("link-1", expect.objectContaining({ version: 4, body: "Tighten it", clientId: first }));
		expect(replyArtifactShareThread).toHaveBeenCalledExactlyOnceWith("link-1", "t1", expect.objectContaining({ body: "And the intro" }));
		expect(useArtifactCommentsStore.getState().pending[key]?.threads?.map((thread) => thread.id)).toEqual([resolved]);
	});

	it("leaves a thread the server refuses on this computer", async () => {
		const store = useArtifactCommentsStore.getState();
		store.addThread(key, owner, { place: { kind: "file" }, body: "Keeps" });
		const kept = store.addThread(key, owner, { place: { kind: "file" }, body: "Refused" });
		expect(await carryLocalThreads(fakeClient("Refused").client, "link-1", key, EMPTY)).toEqual({ carried: 1, failed: 1 });
		expect(useArtifactCommentsStore.getState().pending[key]?.threads?.map((thread) => thread.id)).toEqual([kept]);
	});

	it("shortens the quote, never the comment, to fit the body limit", () => {
		const comment = "x".repeat(4990);
		const thread = { id: "b", createdAt: "", place: { kind: "selection" as const, quote: "Ship on Friday." }, comments: [{ id: "c", body: comment, createdAt: "" }] };
		const { body } = publishedThreadStart(thread, EMPTY);
		expect(body.endsWith(comment)).toBe(true);
		expect(body.length).toBeLessThanOrEqual(5000);
		expect(body.startsWith("> Ship…\n\n")).toBe(true);
		const full = { ...thread, comments: [{ id: "c", body: "y".repeat(5000), createdAt: "" }] };
		expect(publishedThreadStart(full, EMPTY).body).toBe("y".repeat(5000));
	});

	it("keeps a thread replied to while it was being carried, so the reply is not lost", async () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place: { kind: "file" }, body: "Tighten it" });
		const { client, createArtifactShareThread } = fakeClient();
		createArtifactShareThread.mockImplementationOnce(async () => {
			useArtifactCommentsStore.getState().replyThread(key, id, "Late reply");
			return { id: "t1" };
		});
		expect(await carryLocalThreads(client, "link-1", key, EMPTY)).toEqual({ carried: 0, failed: 1 });
		expect(useArtifactCommentsStore.getState().pending[key]?.threads?.[0]?.comments.map((comment) => comment.body)).toEqual(["Tighten it", "Late reply"]);
	});
});
