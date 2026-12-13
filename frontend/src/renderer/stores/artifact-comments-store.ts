import { useMemo } from "react";
import { create } from "zustand";
import type { ArtifactCommentPlace } from "../../shared/artifact-comment-batch";
import { isLocal } from "../lib/hosts";

/** A comment on an artifact that has not gone to the agent yet. */
export type PendingArtifactComment = {
	id: string;
	place: ArtifactCommentPlace;
	feedback: string;
	createdAt: string;
	/** The file's version (its last change) when the comment was written, to tell when the file has changed since. */
	stamp?: string;
};

/** Which artifact a list of comments is on: its session, and the file as last seen. */
export type ArtifactCommentsOwner = {
	sessionId: string;
	/** The remote host the session runs on; unset for this computer's own and Cloud sessions. */
	hostId?: string;
	/** The artifact's identity, kept when its file is renamed; unset for a file AO does not track yet. */
	artifactId?: string;
	path: string;
	name: string;
};

/** One artifact's unsent comments, oldest first, and whose they are. */
export type PendingArtifact = ArtifactCommentsOwner & { comments: PendingArtifactComment[] };

/** Sends one message to the session's agent, as the artifact's view would. */
export type ArtifactCommentSender = (message: string) => Promise<void>;

/** The artifact open in a session's viewer, whose comments the chat sends along with a message. */
export type FocusedArtifact = { key: string; path: string; name: string; send: ArtifactCommentSender };

const STORAGE_KEY = "ao.artifactComments.v2";
/** Where comments were kept before they followed the artifact's identity: by session and path. */
const LEGACY_STORAGE_KEY = "ao.artifactComments.pending";

/**
 * One artifact of one session, on one host: by its identity, which a rename
 * keeps, or by its path while AO does not track the file yet.
 */
export function artifactCommentsKey(sessionId: string, path: string, hostId?: string, artifactId?: string): string {
	return [artifactCommentsHost(hostId) ?? "", sessionId, artifactId ? `id:${artifactId}` : `path:${path}`].join("\u0000");
}

/** One session, on one host. */
export function artifactCommentsSessionKey(sessionId: string, hostId?: string): string {
	return [artifactCommentsHost(hostId) ?? "", sessionId].join("\u0000");
}

/** The host comments are kept under: none for this computer's own sessions, however a view names it. */
export function artifactCommentsHost(hostId: string | undefined): string | undefined {
	return hostId && !isLocal(hostId) ? hostId : undefined;
}

function isPlace(value: unknown): value is ArtifactCommentPlace {
	if (!value || typeof value !== "object") return false;
	const place = value as Record<string, unknown>;
	if (place.kind === "selection") return typeof place.quote === "string";
	if (place.kind === "line") return typeof place.line === "number" && (place.code === undefined || typeof place.code === "string");
	if (place.kind === "media") {
		const anchor = place.anchor as Record<string, unknown> | null;
		return Boolean(anchor) && typeof anchor === "object" && (anchor!.kind === "image" || anchor!.kind === "video");
	}
	if (place.kind === "described") return typeof place.where === "string";
	return place.kind === "file";
}

function validComments(comments: unknown): PendingArtifactComment[] {
	if (!Array.isArray(comments)) return [];
	return comments.filter((comment): comment is PendingArtifactComment =>
		Boolean(comment) && typeof comment === "object"
		&& typeof comment.id === "string" && typeof comment.feedback === "string"
		&& typeof comment.createdAt === "string" && isPlace(comment.place)
		&& (comment.stamp === undefined || typeof comment.stamp === "string"));
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

/** The saved lists, as written by this version. */
function readSaved(raw: string): Record<string, PendingArtifact> {
	const saved: unknown = JSON.parse(raw);
	if (!saved || typeof saved !== "object") return {};
	const artifacts = (saved as { artifacts?: unknown }).artifacts;
	if (!artifacts || typeof artifacts !== "object") return {};
	const pending: Record<string, PendingArtifact> = {};
	for (const value of Object.values(artifacts as Record<string, unknown>)) {
		if (!value || typeof value !== "object") continue;
		const entry = value as Record<string, unknown>;
		if (typeof entry.sessionId !== "string" || !entry.sessionId || typeof entry.path !== "string" || !entry.path || typeof entry.name !== "string") continue;
		const comments = validComments(entry.comments);
		if (comments.length === 0) continue;
		const owner: ArtifactCommentsOwner = { sessionId: entry.sessionId, hostId: artifactCommentsHost(optionalString(entry.hostId)), artifactId: optionalString(entry.artifactId), path: entry.path, name: entry.name };
		// Keyed again from what it holds, so a hand-edited or stale key cannot misfile it.
		const key = artifactCommentsKey(owner.sessionId, owner.path, owner.hostId, owner.artifactId);
		const known = new Set((pending[key]?.comments ?? []).map((comment) => comment.id));
		pending[key] = { ...owner, comments: [...(pending[key]?.comments ?? []), ...comments.filter((comment) => !known.has(comment.id))] };
	}
	return pending;
}

/** The lists kept before comments followed the artifact's identity, keyed `host \0 session \0 path`. */
function readLegacy(raw: string): Record<string, PendingArtifact> {
	const saved: unknown = JSON.parse(raw);
	if (!saved || typeof saved !== "object") return {};
	const pending: Record<string, PendingArtifact> = {};
	for (const [legacyKey, value] of Object.entries(saved as Record<string, unknown>)) {
		const parts = legacyKey.split("\u0000");
		if (parts.length !== 3 || !parts[1] || !parts[2] || !value || typeof value !== "object") continue;
		const { name, comments } = value as { name?: unknown; comments?: unknown };
		const valid = validComments(comments);
		if (typeof name !== "string" || valid.length === 0) continue;
		const owner: ArtifactCommentsOwner = { sessionId: parts[1], hostId: artifactCommentsHost(parts[0]), path: parts[2], name };
		pending[artifactCommentsKey(owner.sessionId, owner.path, owner.hostId)] = { ...owner, comments: valid };
	}
	return pending;
}

function storage(): Storage | null {
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

/**
 * The saved lists. Lists kept by an earlier version move to this version's
 * place once, by path; the old copy goes only after the new one is written,
 * so a failed write loses nothing.
 */
function readPending(): Record<string, PendingArtifact> {
	const store = storage();
	if (!store) return {};
	let pending: Record<string, PendingArtifact> = {};
	try {
		const raw = store.getItem(STORAGE_KEY);
		if (raw) pending = readSaved(raw);
	} catch {}
	try {
		const legacy = store.getItem(LEGACY_STORAGE_KEY);
		if (legacy !== null) {
			const moved = readLegacy(legacy);
			for (const [key, entry] of Object.entries(moved)) {
				const known = new Set((pending[key]?.comments ?? []).map((comment) => comment.id));
				pending[key] = { ...entry, ...pending[key], comments: [...(pending[key]?.comments ?? []), ...entry.comments.filter((comment) => !known.has(comment.id))] };
			}
			// Gone once the lists it held are written in the new place: now, or at the next save that succeeds.
			legacyLeft = true;
			savePending(pending);
		}
	} catch {}
	return pending;
}

/** The earlier version's copy is still on disk, its lists already in memory. */
let legacyLeft = false;

let warnedUnsaved = false;

/** Writes the lists; false when they could not be (storage full or off), in which case they live on in memory. */
function savePending(pending: Record<string, PendingArtifact>): boolean {
	const store = storage();
	if (!store) return keptUnsaved("no storage");
	try {
		store.setItem(STORAGE_KEY, JSON.stringify({ version: 2, artifacts: pending }));
		if (legacyLeft) {
			store.removeItem(LEGACY_STORAGE_KEY);
			legacyLeft = false;
		}
		return true;
	} catch (error) {
		return keptUnsaved(error);
	}
}

function keptUnsaved(reason: unknown): false {
	if (!warnedUnsaved) {
		warnedUnsaved = true;
		console.warn("Artifact comments could not be saved; they are kept until the app closes.", reason);
	}
	return false;
}

type ArtifactCommentsState = {
	/** Unsent comments per artifact, kept across restarts until the agent has them or they are removed. */
	pending: Record<string, PendingArtifact>;
	/**
	 * The ids of comments whose send is in flight. Not saved: the comments
	 * stay in `pending` (and on disk) until the send is accepted, so a restart
	 * mid-send brings them back; while listed here they are in no other send
	 * and not shown.
	 */
	sending: readonly string[];
	/** The artifact each session's viewer shows, by session key. Not saved. */
	focused: Record<string, FocusedArtifact | undefined>;
	/**
	 * Every view holding a session's chat focus, oldest first; the newest one
	 * is `focused`. When it closes the one under it takes the focus back.
	 */
	focusStack: Record<string, readonly { token: symbol; artifact: FocusedArtifact }[]>;
	/** The artifact whose review list is open, if any. Not saved. */
	reviewOpenFor: string | null;
	/** The artifact in comment mode, where a click picks a part of the page to comment on. Not saved. */
	pickingFor: string | null;
	setPicking: (key: string | null) => void;
	/** The comment whose popover is open, beside where it is. Not saved. */
	shown: { key: string; id: string } | null;
	setShown: (shown: { key: string; id: string } | null) => void;
	/** Saves a comment on the artifact's list; returns its id. */
	add: (key: string, owner: ArtifactCommentsOwner, comment: Omit<PendingArtifactComment, "id" | "createdAt">) => string;
	remove: (key: string, id: string) => void;
	/**
	 * The artifact as its view now sees it: its list moves under `key` from
	 * where it was kept before (its path, before AO tracked the file, or a
	 * path it was renamed from), and takes its current path and name.
	 */
	adopt: (key: string, owner: ArtifactCommentsOwner, from: readonly string[]) => void;
	/** Marks comments as on their way: out of view and out of any other send, still saved. */
	markSending: (ids: readonly string[]) => void;
	/** Their send failed: back in view, to send again. */
	unmarkSending: (ids: readonly string[]) => void;
	/** Their send was accepted: gone for good, from whichever artifact holds them now. */
	settle: (ids: readonly string[]) => void;
	clear: (key: string) => void;
	/** Drops every comment on a session's artifacts, as when the session is deleted. */
	pruneSession: (sessionId: string, hostId?: string) => void;
	/** Drops the comments on one of a session's files, as when the file is deleted: by its identity when AO tracks it. */
	pruneArtifact: (sessionId: string, path: string, hostId?: string, artifactId?: string) => void;
	/** Holds the session's chat focus for `artifact` while the view that holds `token` shows. */
	holdFocus: (sessionKey: string, token: symbol, artifact: FocusedArtifact) => void;
	releaseFocus: (sessionKey: string, token: symbol) => void;
	setReviewOpen: (key: string | null) => void;
};

/** `pending` with `key`'s list set to `comments` (gone when empty), saved. */
function withComments(pending: Record<string, PendingArtifact>, key: string, owner: ArtifactCommentsOwner, comments: PendingArtifactComment[]): Record<string, PendingArtifact> {
	const { [key]: _previous, ...rest } = pending;
	const next = comments.length > 0 ? { ...rest, [key]: { ...ownerOf(owner), comments } } : rest;
	savePending(next);
	return next;
}

function ownerOf(entry: ArtifactCommentsOwner): ArtifactCommentsOwner {
	return { sessionId: entry.sessionId, hostId: artifactCommentsHost(entry.hostId), artifactId: entry.artifactId || undefined, path: entry.path, name: entry.name };
}

/** `pending` without the comments `ids`, wherever they are; the same object when none were there. */
function withoutComments(pending: Record<string, PendingArtifact>, ids: readonly string[]): Record<string, PendingArtifact> {
	if (ids.length === 0) return pending;
	let next = pending;
	for (const [key, entry] of Object.entries(pending)) {
		if (!entry.comments.some((comment) => ids.includes(comment.id))) continue;
		const kept = entry.comments.filter((comment) => !ids.includes(comment.id));
		const { [key]: _previous, ...rest } = next;
		next = kept.length > 0 ? { ...rest, [key]: { ...entry, comments: kept } } : rest;
	}
	if (next !== pending) savePending(next);
	return next;
}

/** The state without the lists `gone` picks, and what pointed at them; the same state when none match. */
function pruned(state: ArtifactCommentsState, gone: (entry: PendingArtifact) => boolean): ArtifactCommentsState | Partial<ArtifactCommentsState> {
	const goneKeys = new Set(Object.entries(state.pending).filter(([, entry]) => gone(entry)).map(([key]) => key));
	if (goneKeys.size === 0) return state;
	const goneIds = new Set([...goneKeys].flatMap((key) => state.pending[key]!.comments.map((comment) => comment.id)));
	const pending = Object.fromEntries(Object.entries(state.pending).filter(([key]) => !goneKeys.has(key)));
	savePending(pending);
	return {
		pending,
		sending: state.sending.filter((id) => !goneIds.has(id)),
		pickingFor: state.pickingFor && goneKeys.has(state.pickingFor) ? null : state.pickingFor,
		shown: state.shown && goneKeys.has(state.shown.key) ? null : state.shown,
		reviewOpenFor: state.reviewOpenFor && goneKeys.has(state.reviewOpenFor) ? null : state.reviewOpenFor,
	};
}

function topOf(stack: readonly { artifact: FocusedArtifact }[] | undefined): FocusedArtifact | undefined {
	return stack?.[stack.length - 1]?.artifact;
}

export const useArtifactCommentsStore = create<ArtifactCommentsState>((set) => ({
	pending: readPending(),
	sending: [],
	focused: {},
	focusStack: {},
	reviewOpenFor: null,
	pickingFor: null,
	setPicking: (key) => set({ pickingFor: key }),
	shown: null,
	setShown: (shown) => set({ shown }),
	add: (key, owner, comment) => {
		const id = crypto.randomUUID();
		set((state) => ({
			pending: withComments(state.pending, key, owner, [
				...(state.pending[key]?.comments ?? []),
				{ ...comment, id, createdAt: new Date().toISOString() },
			]),
		}));
		return id;
	},
	remove: (key, id) => set((state) => {
		const artifact = state.pending[key];
		if (!artifact) return {};
		return { pending: withComments(state.pending, key, artifact, artifact.comments.filter((comment) => comment.id !== id)) };
	}),
	adopt: (key, owner, from) => set((state) => {
		const current = state.pending[key];
		const sources = from.filter((other) => other !== key && state.pending[other]?.sessionId === owner.sessionId);
		const fresh = ownerOf(owner);
		const renamed = Boolean(current) && (current!.path !== fresh.path || current!.name !== fresh.name || current!.artifactId !== fresh.artifactId);
		if (sources.length === 0 && !renamed) return state;
		const known = new Set((current?.comments ?? []).map((comment) => comment.id));
		// Written in order, whichever list each was kept on.
		const comments = [...(current?.comments ?? []), ...sources.flatMap((other) => state.pending[other]!.comments.filter((comment) => !known.has(comment.id)))]
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
		let pending = state.pending;
		for (const other of sources) {
			const { [other]: _moved, ...rest } = pending;
			pending = rest;
		}
		const moved: Partial<ArtifactCommentsState> = { pending: withComments(pending, key, fresh, comments) };
		// What pointed at a moved list points at its new place.
		if (state.pickingFor && sources.includes(state.pickingFor)) moved.pickingFor = key;
		if (state.shown && sources.includes(state.shown.key)) moved.shown = { key, id: state.shown.id };
		if (state.reviewOpenFor && sources.includes(state.reviewOpenFor)) moved.reviewOpenFor = key;
		return moved;
	}),
	markSending: (ids) => set((state) => {
		const added = ids.filter((id) => !state.sending.includes(id));
		return added.length > 0 ? { sending: [...state.sending, ...added] } : state;
	}),
	unmarkSending: (ids) => set((state) => (state.sending.some((id) => ids.includes(id)) ? { sending: state.sending.filter((id) => !ids.includes(id)) } : state)),
	settle: (ids) => set((state) => {
		const pending = withoutComments(state.pending, ids);
		const listed = state.sending.some((id) => ids.includes(id));
		if (pending === state.pending && !listed) return state;
		return { pending, sending: listed ? state.sending.filter((id) => !ids.includes(id)) : state.sending };
	}),
	clear: (key) => set((state) => {
		// Comments on their way are the send's to settle; the rest go.
		const artifact = state.pending[key];
		if (!artifact) return { reviewOpenFor: state.reviewOpenFor === key ? null : state.reviewOpenFor };
		return {
			pending: withComments(state.pending, key, artifact, artifact.comments.filter((comment) => state.sending.includes(comment.id))),
			reviewOpenFor: state.reviewOpenFor === key ? null : state.reviewOpenFor,
		};
	}),
	pruneSession: (sessionId, hostId) => set((state) => pruned(state, (entry) => entry.sessionId === sessionId && entry.hostId === artifactCommentsHost(hostId))),
	pruneArtifact: (sessionId, path, hostId, artifactId) => set((state) => pruned(state, (entry) => entry.sessionId === sessionId && entry.hostId === artifactCommentsHost(hostId)
		// A tracked file's list is its own wherever it was last seen; one kept by path is the file's at that path.
		&& (entry.artifactId ? entry.artifactId === (artifactId || undefined) || (!artifactId && entry.path === path) : entry.path === path))),
	holdFocus: (sessionKey, token, artifact) => set((state) => {
		const current = state.focusStack[sessionKey] ?? [];
		const index = current.findIndex((entry) => entry.token === token);
		const unchanged = index >= 0 && current[index]!.artifact.key === artifact.key && current[index]!.artifact.send === artifact.send && current[index]!.artifact.name === artifact.name && current[index]!.artifact.path === artifact.path;
		if (unchanged) return {};
		// A view already holding focus keeps its place; a new one goes on top.
		const stack = index >= 0 ? current.map((entry, at) => (at === index ? { token, artifact } : entry)) : [...current, { token, artifact }];
		return { focusStack: { ...state.focusStack, [sessionKey]: stack }, focused: { ...state.focused, [sessionKey]: topOf(stack) } };
	}),
	releaseFocus: (sessionKey, token) => set((state) => {
		const current = state.focusStack[sessionKey];
		if (!current?.some((entry) => entry.token === token)) return {};
		const stack = current.filter((entry) => entry.token !== token);
		return { focusStack: { ...state.focusStack, [sessionKey]: stack }, focused: { ...state.focused, [sessionKey]: topOf(stack) } };
	}),
	setReviewOpen: (key) => set({ reviewOpenFor: key }),
}));

/** The comments on one artifact that can be sent now: saved, and not already on their way. */
export function unsentArtifactComments(state: Pick<ArtifactCommentsState, "pending" | "sending">, key: string): PendingArtifactComment[] {
	return (state.pending[key]?.comments ?? []).filter((comment) => !state.sending.includes(comment.id));
}

const NO_COMMENTS: readonly PendingArtifactComment[] = [];

/** The unsent comments on one artifact, oldest first, leaving out those on their way. */
export function usePendingArtifactComments(key: string | null): readonly PendingArtifactComment[] {
	const comments = useArtifactCommentsStore((state) => (key ? state.pending[key]?.comments : undefined) ?? NO_COMMENTS);
	const inFlight = useArtifactCommentsStore((state) => state.sending);
	return useMemo(() => (inFlight.length === 0 ? comments : comments.filter((comment) => !inFlight.includes(comment.id))), [comments, inFlight]);
}
