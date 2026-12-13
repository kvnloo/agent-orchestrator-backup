import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseArtifactCommentBatch } from "../../shared/artifact-comment-batch";
import { sendArtifactComments } from "../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, artifactCommentsSessionKey, unsentArtifactComments, useArtifactCommentsStore } from "./artifact-comments-store";

const key = artifactCommentsKey("session-1", "notes.md");
const notes = { sessionId: "session-1", path: "notes.md", name: "notes.md" };
const STORAGE_KEY = "ao.artifactComments.v2";
const LEGACY_STORAGE_KEY = "ao.artifactComments.pending";

function saved(): Record<string, { sessionId: string; path: string; name: string; artifactId?: string; comments: { feedback: string }[] }> {
	return JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}").artifacts ?? {};
}

/** The store as a fresh start of the app reads it from disk. */
async function restart() {
	vi.resetModules();
	const fresh = await import("./artifact-comments-store");
	return fresh.useArtifactCommentsStore.getState();
}

describe("artifact comments store", () => {
	beforeEach(() => {
		window.localStorage.clear();
		useArtifactCommentsStore.setState({ pending: {}, sending: [], focused: {}, focusStack: {}, reviewOpenFor: null, pickingFor: null, shown: null });
	});

	it("keeps comments per artifact, in order, across a restart", async () => {
		const { add } = useArtifactCommentsStore.getState();
		add(key, notes, { place: { kind: "selection", quote: "Intro" }, feedback: "Shorter." });
		add(key, notes, { place: { kind: "file" }, feedback: "Add a summary.", stamp: "2026-12-13T10:00:00Z" });
		add(artifactCommentsKey("session-1", "other.md"), { ...notes, path: "other.md", name: "other.md" }, { place: { kind: "file" }, feedback: "Elsewhere." });
		expect(useArtifactCommentsStore.getState().pending[key]?.comments.map((comment) => comment.feedback)).toEqual(["Shorter.", "Add a summary."]);
		expect(saved()[key]?.comments).toHaveLength(2);
		const state = await restart();
		expect(state.pending[key]).toMatchObject({ sessionId: "session-1", path: "notes.md", name: "notes.md" });
		expect(state.pending[key]?.comments.map((comment) => [comment.feedback, comment.stamp])).toEqual([["Shorter.", undefined], ["Add a summary.", "2026-12-13T10:00:00Z"]]);
	});

	it("keys an artifact by its identity once AO tracks it, and by its path before", () => {
		expect(artifactCommentsKey("s", "a.md", undefined, "art-1")).toBe(artifactCommentsKey("s", "renamed.md", undefined, "art-1"));
		expect(artifactCommentsKey("s", "a.md")).not.toBe(artifactCommentsKey("s", "a.md", undefined, "art-1"));
		expect(artifactCommentsKey("s", "a.md", "host-a")).not.toBe(artifactCommentsKey("s", "a.md", "host-b"));
	});

	it("moves comments kept by an earlier version to the new place, once, by path", async () => {
		const legacyKey = ["host-1", "session-1", "docs/notes.md"].join("\u0000");
		window.localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify({
			[legacyKey]: { name: "notes.md", comments: [{ id: "c1", place: { kind: "line", line: 3 }, feedback: "Typo.", createdAt: "2026-12-01T00:00:00Z" }] },
			// Not a key it ever wrote, and a comment with no place: both left behind.
			bogus: { name: "x", comments: [{ id: "c2", place: { kind: "file" }, feedback: "x", createdAt: "x" }] },
			[["", "session-2", "a.md"].join("\u0000")]: { name: "a.md", comments: [{ id: "c3", feedback: "no place", createdAt: "x" }] },
		}));
		const state = await restart();
		const moved = artifactCommentsKey("session-1", "docs/notes.md", "host-1");
		expect(Object.keys(state.pending)).toEqual([moved]);
		expect(state.pending[moved]).toMatchObject({ sessionId: "session-1", hostId: "host-1", path: "docs/notes.md", name: "notes.md" });
		expect(window.localStorage.getItem(LEGACY_STORAGE_KEY)).toBeNull();
		expect(saved()[moved]?.comments.map((comment) => comment.feedback)).toEqual(["Typo."]);
	});

	it("keeps the old copy when the new one cannot be written", async () => {
		const legacyKey = ["", "session-1", "notes.md"].join("\u0000");
		window.localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify({ [legacyKey]: { name: "notes.md", comments: [{ id: "c1", place: { kind: "file" }, feedback: "Keep.", createdAt: "2026-12-01T00:00:00Z" }] } }));
		const setItem = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("full"); });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const state = await restart();
			// Still in memory for this run, and still on disk for the next.
			expect(state.pending[artifactCommentsKey("session-1", "notes.md")]?.comments).toHaveLength(1);
			expect(window.localStorage.getItem(LEGACY_STORAGE_KEY)).not.toBeNull();
			setItem.mockRestore();
			// The next save that succeeds writes them in the new place, so the old copy goes then.
			state.add(artifactCommentsKey("session-1", "b.md"), { ...notes, path: "b.md", name: "b.md" }, { place: { kind: "file" }, feedback: "Later." });
			expect(window.localStorage.getItem(LEGACY_STORAGE_KEY)).toBeNull();
			expect(Object.keys(saved())).toHaveLength(2);
		} finally {
			setItem.mockRestore();
			warn.mockRestore();
		}
	});

	it("reads past malformed saved data, keeping what is whole", async () => {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 2, artifacts: {
			ok: { sessionId: "session-1", path: "notes.md", name: "notes.md", comments: [
				{ id: "c1", place: { kind: "file" }, feedback: "Whole.", createdAt: "2026-12-01T00:00:00Z" },
				{ id: "c2", place: { kind: "line" }, feedback: "No line number.", createdAt: "2026-12-01T00:00:00Z" },
				{ id: "c1", place: { kind: "file" }, feedback: "Same id again.", createdAt: "2026-12-01T00:00:00Z" },
			] },
			noSession: { path: "x.md", name: "x.md", comments: [{ id: "c3", place: { kind: "file" }, feedback: "x", createdAt: "x" }] },
			notAnObject: 7,
		} }));
		expect(Object.values((await restart()).pending).map((entry) => entry.comments.map((comment) => comment.feedback))).toEqual([["Whole.", "Same id again."]]);
		window.localStorage.setItem(STORAGE_KEY, "not json");
		window.localStorage.setItem(LEGACY_STORAGE_KEY, "[1, 2]");
		expect((await restart()).pending).toEqual({});
	});

	it("points comment mode, an open note and an open list at a list's new place", () => {
		const store = useArtifactCommentsStore.getState();
		const id = store.add(key, notes, { place: { kind: "file" }, feedback: "Moving." });
		store.setShown({ key, id });
		store.setReviewOpen(key);
		const byId = artifactCommentsKey("session-1", "notes.md", undefined, "art-1");
		store.adopt(byId, { ...notes, artifactId: "art-1" }, [key]);
		expect(useArtifactCommentsStore.getState()).toMatchObject({ shown: { key: byId, id }, reviewOpenFor: byId });
	});

	it("moves a file's comments to its identity, and after a rename keeps them with it", () => {
		const store = useArtifactCommentsStore.getState();
		const byPath = artifactCommentsKey("session-1", "draft.md");
		const old = artifactCommentsKey("session-1", "old.md");
		store.add(byPath, { ...notes, path: "draft.md", name: "draft.md" }, { place: { kind: "file" }, feedback: "Before tracking." });
		store.add(old, { ...notes, path: "old.md", name: "old.md" }, { place: { kind: "file" }, feedback: "Before the rename." });
		store.add(artifactCommentsKey("session-2", "old.md"), { ...notes, sessionId: "session-2", path: "old.md", name: "old.md" }, { place: { kind: "file" }, feedback: "Another session's." });
		store.setPicking(old);
		const byId = artifactCommentsKey("session-1", "draft.md", undefined, "art-1");
		store.adopt(byId, { ...notes, artifactId: "art-1", path: "draft.md", name: "draft.md" }, [byPath, old]);
		const state = useArtifactCommentsStore.getState();
		expect(state.pending[byId]?.comments.map((comment) => comment.feedback)).toEqual(["Before tracking.", "Before the rename."]);
		expect(state.pending[byPath]).toBeUndefined();
		expect(state.pending[old]).toBeUndefined();
		expect(state.pickingFor).toBe(byId);
		expect(state.pending[artifactCommentsKey("session-2", "old.md")]).toBeDefined();
		// Renamed again: the same list, under its new name.
		store.adopt(byId, { ...notes, artifactId: "art-1", path: "final.md", name: "final.md" }, []);
		expect(useArtifactCommentsStore.getState().pending[byId]).toMatchObject({ path: "final.md", name: "final.md" });
		expect(saved()[byId]).toMatchObject({ path: "final.md", artifactId: "art-1" });
	});

	it("leaves the state alone when there is nothing to move", () => {
		const before = useArtifactCommentsStore.getState();
		before.adopt(artifactCommentsKey("session-1", "x.md", undefined, "art-9"), { ...notes, artifactId: "art-9", path: "x.md", name: "x.md" }, [artifactCommentsKey("session-1", "x.md")]);
		expect(useArtifactCommentsStore.getState()).toBe(before);
	});

	it("drops a deleted file's comments by its identity, wherever its list last saw it", () => {
		const store = useArtifactCommentsStore.getState();
		const byId = artifactCommentsKey("session-1", "draft.md", undefined, "art-1");
		store.add(byId, { ...notes, artifactId: "art-1", path: "draft.md", name: "draft.md" }, { place: { kind: "file" }, feedback: "Renamed since." });
		// A new file at the old path, not tracked yet, keeps its own.
		const newcomer = artifactCommentsKey("session-1", "draft.md");
		store.add(newcomer, { ...notes, path: "draft.md", name: "draft.md" }, { place: { kind: "file" }, feedback: "The new draft's." });
		store.pruneArtifact("session-1", "final.md", undefined, "art-1");
		expect(Object.keys(useArtifactCommentsStore.getState().pending)).toEqual([newcomer]);
		// Deleting the untracked file by its path leaves nothing.
		store.pruneArtifact("session-1", "draft.md");
		expect(useArtifactCommentsStore.getState().pending).toEqual({});
	});

	it("names this computer the same way whether a view says local or nothing", () => {
		expect(artifactCommentsKey("s", "a.md", "local")).toBe(artifactCommentsKey("s", "a.md"));
		const store = useArtifactCommentsStore.getState();
		store.add(artifactCommentsKey("s", "a.md", "local"), { sessionId: "s", hostId: "local", path: "a.md", name: "a.md" }, { place: { kind: "file" }, feedback: "x" });
		expect(useArtifactCommentsStore.getState().pending[artifactCommentsKey("s", "a.md")]?.hostId).toBeUndefined();
		store.pruneSession("s", "local");
		expect(useArtifactCommentsStore.getState().pending).toEqual({});
	});

	it("drops a deleted session's comments, and a deleted file's", () => {
		const store = useArtifactCommentsStore.getState();
		store.add(key, notes, { place: { kind: "file" }, feedback: "Mine." });
		const other = artifactCommentsKey("session-1", "b.md", undefined, "art-2");
		store.add(other, { ...notes, artifactId: "art-2", path: "b.md", name: "b.md" }, { place: { kind: "file" }, feedback: "Also mine." });
		const remote = artifactCommentsKey("session-1", "notes.md", "host-1");
		store.add(remote, { ...notes, hostId: "host-1" }, { place: { kind: "file" }, feedback: "Same session id, another host." });
		store.pruneArtifact("session-1", "b.md");
		expect(useArtifactCommentsStore.getState().pending[other]).toBeUndefined();
		expect(useArtifactCommentsStore.getState().pending[key]).toBeDefined();
		store.setPicking(key);
		store.pruneSession("session-1");
		const state = useArtifactCommentsStore.getState();
		expect(state.pending[key]).toBeUndefined();
		expect(state.pickingFor).toBeNull();
		expect(state.pending[remote]).toBeDefined();
		expect(Object.keys(saved())).toEqual([remote]);
	});

	it("sends one artifact's comments as one message and empties its list", async () => {
		const { add } = useArtifactCommentsStore.getState();
		add(key, notes, { place: { kind: "selection", quote: "Intro" }, feedback: "Shorter." });
		add(key, notes, { place: { kind: "line", line: 3 }, feedback: "Typo." });
		const send = vi.fn(async (_message: string) => {});
		await sendArtifactComments("notes.md", "notes.md", useArtifactCommentsStore.getState().pending[key]!.comments, send);
		expect(send).toHaveBeenCalledTimes(1);
		expect(parseArtifactCommentBatch(send.mock.calls[0]![0])?.comments).toHaveLength(2);
		expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined();
	});

	it("puts the comments back when the send fails", async () => {
		const { add } = useArtifactCommentsStore.getState();
		add(key, notes, { place: { kind: "file" }, feedback: "Keep me." });
		const comments = useArtifactCommentsStore.getState().pending[key]!.comments;
		await expect(sendArtifactComments("notes.md", "notes.md", comments, async () => { throw new Error("offline"); })).rejects.toThrow("offline");
		expect(useArtifactCommentsStore.getState().pending[key]?.comments.map((comment) => comment.feedback)).toEqual(["Keep me."]);
		expect(useArtifactCommentsStore.getState().sending).toEqual([]);
	});

	it("keeps comments saved while their send is in flight, hidden from any other send", async () => {
		const { add } = useArtifactCommentsStore.getState();
		add(key, notes, { place: { kind: "file" }, feedback: "On its way." });
		const comments = useArtifactCommentsStore.getState().pending[key]!.comments;
		let accept!: () => void;
		const sending = sendArtifactComments("notes.md", "notes.md", comments, () => new Promise<void>((resolve) => { accept = resolve; }));
		// Still on disk, so a restart now brings it back; not offered to a second send.
		expect(saved()[key]?.comments).toHaveLength(1);
		expect(unsentArtifactComments(useArtifactCommentsStore.getState(), key)).toEqual([]);
		accept();
		await sending;
		expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined();
		expect(saved()[key]).toBeUndefined();
	});

	it("settles comments whose list moved while they were on their way", async () => {
		const { add } = useArtifactCommentsStore.getState();
		add(key, notes, { place: { kind: "file" }, feedback: "Renamed mid-send." });
		const comments = useArtifactCommentsStore.getState().pending[key]!.comments;
		let accept!: () => void;
		const sending = sendArtifactComments("notes.md", "notes.md", comments, () => new Promise<void>((resolve) => { accept = resolve; }));
		const byId = artifactCommentsKey("session-1", "notes.md", undefined, "art-1");
		useArtifactCommentsStore.getState().adopt(byId, { ...notes, artifactId: "art-1" }, [key]);
		accept();
		await sending;
		expect(useArtifactCommentsStore.getState().pending).toEqual({});
	});

	it("splits a long batch into whole messages and keeps the comments of one that fails", async () => {
		const { add } = useArtifactCommentsStore.getState();
		for (const letter of ["a", "b", "c"]) add(key, notes, { place: { kind: "file" }, feedback: letter.repeat(1800) });
		const comments = useArtifactCommentsStore.getState().pending[key]!.comments;
		const send = vi.fn(async (_message: string) => {}).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"));
		await expect(sendArtifactComments("notes.md", "notes.md", comments, send)).rejects.toThrow("offline");
		expect(send).toHaveBeenCalledTimes(2);
		const first = parseArtifactCommentBatch(send.mock.calls[0]![0]);
		expect(first?.comments.map((comment) => comment.feedback)).toEqual(["a".repeat(1800), "b".repeat(1800)]);
		expect(unsentArtifactComments(useArtifactCommentsStore.getState(), key).map((comment) => comment.feedback)).toEqual(["c".repeat(1800)]);
	});

	it("gives the chat focus back to the view under one that closes", () => {
		const { holdFocus, releaseFocus } = useArtifactCommentsStore.getState();
		const session = artifactCommentsSessionKey("session-1");
		const file = Symbol("file");
		const page = Symbol("page");
		const send = async () => {};
		holdFocus(session, file, { key, path: "notes.md", name: "notes.md", send });
		holdFocus(session, page, { key, path: "notes.md", name: "notes.md (page)", send });
		expect(useArtifactCommentsStore.getState().focused[session]?.name).toBe("notes.md (page)");
		releaseFocus(session, page);
		expect(useArtifactCommentsStore.getState().focused[session]?.name).toBe("notes.md");
		releaseFocus(session, file);
		expect(useArtifactCommentsStore.getState().focused[session]).toBeUndefined();
	});
});
