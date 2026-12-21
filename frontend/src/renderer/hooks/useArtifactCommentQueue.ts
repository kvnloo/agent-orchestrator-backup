import { useCallback, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { ArtifactCommentPlace } from "../../shared/artifact-comment-batch";
import type { FileAnnotationTarget } from "../../shared/file-annotations";
import type { ActiveFileAnnotationTarget, FileAnnotationModel } from "../components/WorkspaceDiffView";
import { sendErrorMessage, type SessionMessageSender } from "../components/artifact-comments/ArtifactChatDock";
import type { ArtifactThreadActions, Viewer } from "../components/artifact-comments/ArtifactCommentsPanel";
import { carryLocalThreads, versionClientId } from "../components/artifact-comments/carry-local-threads";
import { publishedThreadAsLocal, publishedThreadFor } from "../components/artifact-comments/published-threads";
import { sendFileNotes } from "../components/artifact-comments/send-file-notes";
import { isPendingId, useArtifactComments } from "../components/artifact-comments/useArtifactComments";
import { heldArtifactNoteIds } from "../components/chat/ArtifactNotesCards";
import type { ArtifactCommentThread } from "../../shared/artifact-comments";
import { artifactCommentsKey, deliveredThreads, forgetLinkThreads, threadNoteText, useArtifactCommentsStore, useArtifactThreads, type LocalArtifactThread, type PendingArtifactComment } from "../stores/artifact-comments-store";
import { useUiStore } from "../stores/ui-store";

/** An artifact beyond its path, as the views that list it know it. */
export type ArtifactIdentity = {
	/** Kept across renames; unset for a file AO does not track yet. */
	id?: string;
	/** Paths the file had before, most recent first. */
	previousPaths?: readonly string[];
	/** The file's current version (its last change), stamped on each new comment. */
	version?: string;
	/** Another file was renamed from this one's path: comments kept under the path may be that file's. */
	pathShared?: boolean;
};

/** What follows adding a comment: nothing, the chat box, or sending it now. */
export type ArtifactCommentThen = "note" | "chat" | "send";

/** What a comment box was opened on, in the words the agent gets. */
function artifactCommentPlace(target: FileAnnotationTarget): ArtifactCommentPlace {
	if (target.quote != null) return { kind: "selection", quote: target.quote };
	// A picked element with no text is told by what it is, not found again by its text.
	if (target.element != null) return { kind: "described", where: target.element };
	if (target.side !== "file" || target.line != null) {
		const line = target.newLine ?? target.line;
		if (line != null) {
			const endLine = target.endLine != null && target.endLine > line ? target.endLine : undefined;
			return { kind: "line", line, ...(endLine === undefined ? {} : { endLine }), ...(target.lineText != null ? { code: target.lineText } : {}) };
		}
	}
	return { kind: "file" };
}

/** A published file's threads, on its link rather than here. */
export type PublishedThreads = {
	thread: (id: string) => ArtifactCommentThread | undefined;
	actions: ArtifactThreadActions;
	viewer: Viewer;
	/** Open threads of the file still only on this computer, and putting them on the link. */
	keptHere: number;
	moveHere: () => Promise<{ failed: number; partial: number }>;
};

/** The comment threads on one artifact, kept here or, once published, on its link; `comments` is each open thread's place and first comment. */
export function useArtifactCommentQueue({ artifact, canSend: sessionTakesMessages = true, hostId, name, noFeedback = false, onSent, path, publishedSlug = null, sendMessage, sessionId }: {
	/** Who the file is beyond its path: its identity, which a rename keeps, and its version. */
	artifact?: ArtifactIdentity;
	/** The session takes messages: unset for an archived or deleted one, whose comments stay here. */
	canSend?: boolean;
	hostId?: string;
	name: string;
	/** Takes no new comments, as a file not registered as an artifact; the ones it has stay in use. */
	noFeedback?: boolean;
	/** Runs once every comment asked for was sent, as the Artifacts page opens the session. */
	onSent?: () => void;
	path: string;
	/** The file's published link: its threads are the link's, for everyone it is shared with. */
	publishedSlug?: string | null;
	/** A cloud session's send; unset, the daemon's. */
	sendMessage?: SessionMessageSender;
	sessionId: string;
}) {
	const { t } = useTranslation();
	const artifactId = artifact?.id || undefined;
	const key = artifactCommentsKey(sessionId, path, hostId, artifactId);
	const localThreads = useArtifactThreads(key);
	const link = useArtifactComments(publishedSlug, { panelOpen: true, enabled: Boolean(publishedSlug) });
	const snapshot = publishedSlug ? link.snapshot : undefined;
	const linkThreads = useMemo(() => (snapshot?.threads ?? []).flatMap((thread) => publishedThreadAsLocal(thread) ?? []), [snapshot]);
	const threads = publishedSlug ? linkThreads : localThreads;
	const linkThreadsRef = useRef(linkThreads);
	linkThreadsRef.current = linkThreads;
	// Line threads started on an earlier published version: their line may hold other text now.
	const checkedLines = useMemo(() => new Set((snapshot?.threads ?? []).filter((thread) => thread.version !== snapshot?.version && thread.anchor.kind === "lines").map((thread) => thread.id)), [snapshot]);
	// The chat box's notes of link threads follow each read of the link.
	const allVersions = link.allVersions;
	useEffect(() => {
		if (snapshot) useArtifactCommentsStore.getState().syncSharedNotes(key, linkThreads, allVersions);
	}, [allVersions, key, linkThreads, snapshot]);
	useEffect(() => {
		if (!publishedSlug) forgetLinkThreads(key);
	}, [key, publishedSlug]);
	// A link thread's card closes once the thread is resolved or gone, so Escape is not spent on it; one
	// asked for while already resolved (a chat note's) opens in the thread list instead.
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === key ? state.shown.id : null));
	const lastShown = useRef<string | null>(null);
	useEffect(() => {
		if (!publishedSlug || !shownId) {
			lastShown.current = shownId;
			return;
		}
		// A thread kept here has no card on a published file: the list shows it, beside Move to page. It needs no read of the link.
		const kept = localThreads.some((item) => item.id === shownId);
		if (!snapshot && !kept) {
			// A link thread asked for while the link cannot be read has no card to show: Escape is not spent on it.
			if (link.readFailed) useArtifactCommentsStore.getState().setShown(null);
			return;
		}
		const asked = shownId !== lastShown.current;
		lastShown.current = shownId;
		const thread = linkThreads.find((item) => item.id === shownId);
		if (thread && !thread.resolvedAt) return;
		const store = useArtifactCommentsStore.getState();
		store.setShown(null);
		if (asked && (thread || kept)) store.setListed({ key, id: shownId });
	}, [key, link.readFailed, linkThreads, localThreads, publishedSlug, shownId, snapshot]);
	// Only a published file's owner sends its threads, everyone's, to the agent. Until the link is read
	// (or while it cannot be), the session's owner, who alone sees its link here, still sends what is kept here.
	const canSend = sessionTakesMessages && (!publishedSlug || !snapshot || snapshot.you.isOwner);
	const canSendRef = useRef(canSend);
	canSendRef.current = canSend;
	const comments = useMemo(() => threads.filter((thread) => !thread.resolvedAt).map((thread): PendingArtifactComment => ({
		id: thread.id, place: thread.place, feedback: thread.comments[0]?.body ?? "", createdAt: thread.createdAt, ...(thread.stamp ? { stamp: thread.stamp } : {}),
	})), [threads]);
	const stamp = artifact?.version;
	// Comments kept before AO tracked the file, or on a path it was renamed from, move to the file's own list.
	const previousPaths = (artifact?.previousPaths ?? []).join("\u0000");
	const pathShared = Boolean(artifact?.pathShared);
	useEffect(() => {
		const from = [...(pathShared ? [] : [path]), ...(previousPaths ? previousPaths.split("\u0000") : [])].map((other) => artifactCommentsKey(sessionId, other, hostId));
		useArtifactCommentsStore.getState().adopt(key, { sessionId, hostId, artifactId, path, name }, artifactId ? from : []);
	}, [artifactId, hostId, key, name, path, pathShared, previousPaths, sessionId]);

	// Comment mode ends once the file takes no new comments.
	useEffect(() => {
		if (noFeedback && useArtifactCommentsStore.getState().pickingFor === key) useArtifactCommentsStore.getState().setPicking(null);
	}, [key, noFeedback]);

	const owner = useMemo(() => ({ sessionId, hostId, artifactId, path, name }), [artifactId, hostId, name, path, sessionId]);
	const { markSent } = link;
	/** "tooLong" when a thread is too long for a message; "waiting" when an earlier message carries one. `made`: threads just started, not listed yet. */
	const send = useCallback(async (threadIds?: readonly string[], made: readonly LocalArtifactThread[] = []) => {
		const store = useArtifactCommentsStore.getState();
		// On a published file, a thread the link did not take is still kept here, and goes, when named, as one of this file's own.
		const kept = store.pending[key]?.threads ?? [];
		const localIds = new Set(kept.map((thread) => thread.id));
		const all = publishedSlug ? [...linkThreadsRef.current.filter((thread) => !made.some((item) => item.id === thread.id)), ...made, ...(threadIds ? kept : [])] : kept;
		const open = all.filter((thread) => !thread.resolvedAt && !isPendingId(thread.id) && (!threadIds || threadIds.includes(thread.id)));
		// A thread a chat message carries now, or holds for its retry, is not added again: it would reach the agent twice.
		const held = heldArtifactNoteIds(sessionId, hostId);
		const going = new Set((store.pending[key]?.comments ?? []).filter((note) => note.threadId && (store.sending.includes(note.id) || held.has(note.id))).map((note) => note.threadId));
		const idle = open.filter((thread) => !going.has(thread.id));
		const unsent = threadIds ? idle : idle.filter((thread) => deliveredThreads.get(thread.id) !== threadNoteText(thread));
		// With every thread delivered, sending again means all of them.
		for (const thread of unsent.length > 0 || going.size > 0 ? unsent : idle) {
			if (publishedSlug && !localIds.has(thread.id)) store.addSharedThreadToChat(key, owner, thread, undefined, held);
			else store.addThreadToChat(key, thread.id, undefined, held);
		}
		// Only the open threads' notes: one put in the chat box before its thread was resolved stays there.
		const openIds = new Set(open.map((thread) => thread.id));
		const notes = new Map((useArtifactCommentsStore.getState().pending[key]?.comments ?? []).filter((note) => note.threadId && openIds.has(note.threadId)).map((note) => [note.id, note]));
		const outcome = await sendFileNotes(key, owner, sendMessage, t("remote.sendFailed"), new Set(notes.keys()), (ids) => {
			for (const id of ids) {
				const threadId = notes.get(id)!.threadId!;
				if (!threadIds) deliveredThreads.set(threadId, notes.get(id)!.feedback);
				// Everyone on the link sees it went to the agent.
				if (publishedSlug && !localIds.has(threadId)) void markSent(threadId).catch(() => undefined);
			}
		});
		const finished = outcome.left === 0 && outcome.held === 0;
		if (finished && !threadIds) for (const id of openIds) deliveredThreads.delete(id);
		if (finished && outcome.sent > 0) onSent?.();
		return outcome.left > 0 ? "tooLong" : outcome.held > 0 ? "waiting" : outcome.sent > 0 ? "sent" : "tooLong";
	}, [hostId, key, markSent, onSent, owner, publishedSlug, sendMessage, sessionId, t]);

	const { createThread, refetch } = link;
	const versionRef = useRef(snapshot?.version);
	versionRef.current = snapshot?.version;
	/** A new thread on the link; one the link did not take stays here, with the id moving it later keeps. */
	const addOnLink = useCallback(async (place: ArtifactCommentPlace, body: string, then: ArtifactCommentThen) => {
		const id = crypto.randomUUID();
		const { showGlobalToast } = useUiStore.getState();
		let made: LocalArtifactThread | null;
		try {
			// Before the link's first read, its current version is read first: a thread goes on the version shown.
			const version = versionRef.current ?? (await refetch()).data?.snapshot.version;
			if (version === undefined) throw new Error("The published link could not be read.");
			// The link takes no empty comment: a place alone says so, as Move to page does.
			const start = await publishedThreadFor(place, path, body || t("artifactComments.local.pointComment"));
			const created = await createThread(start.anchor, start.body, await versionClientId(id, version), version);
			// The link keeps no quote on an older version's thread: the agent still gets the whole selection.
			made = publishedThreadAsLocal({ ...created, anchor: start.anchor });
		} catch {
			const store = useArtifactCommentsStore.getState();
			store.addThread(key, owner, { id, place, body, ...(stamp ? { stamp } : {}) });
			showGlobalToast(t("artifacts.share.keepThreadsFailed", { count: 1 }), undefined, "error");
			if (!canSendRef.current) return;
			if (then === "chat") store.addThreadToChat(key, id);
			// Kept here, it still goes to the agent as asked.
			if (then === "send") void send([id]).catch(() => undefined);
			return;
		}
		if (!made || !canSendRef.current) return;
		if (then === "chat") useArtifactCommentsStore.getState().addSharedThreadToChat(key, owner, made);
		if (then !== "send") return;
		await send([made.id], [made]).then(
			(outcome) => (outcome === "sent" ? showGlobalToast(t("browser.sent"), undefined, "success") : showGlobalToast(t(sendOutcomeKey(outcome)), undefined, "error")),
			(error: unknown) => showGlobalToast(sendErrorMessage(error, t), undefined, "error"),
		);
	}, [createThread, key, owner, path, refetch, send, stamp, t]);

	/** `then`: "chat" also puts the thread in the chat box; "send" sends it to the agent now. */
	const addAt = useCallback((place: ArtifactCommentPlace, feedback: string, then: ArtifactCommentThen = "note") => {
		if (noFeedback || (place.kind === "file" && !feedback.trim())) return;
		if (publishedSlug) {
			void addOnLink(place, feedback.trim(), then);
			return;
		}
		const store = useArtifactCommentsStore.getState();
		const id = store.addThread(key, owner, { place, body: feedback.trim(), ...(stamp ? { stamp } : {}) });
		if (!id) return;
		// A session that takes no messages has a chat box that never sends: the thread stays on the file alone.
		if (then === "chat" && canSend) store.addThreadToChat(key, id);
		if (then !== "send" || !canSend) return;
		const { showGlobalToast } = useUiStore.getState();
		void send([id]).then(
			(outcome) => (outcome === "sent" ? showGlobalToast(t("browser.sent"), undefined, "success") : showGlobalToast(t(sendOutcomeKey(outcome)), undefined, "error")),
			(error: unknown) => showGlobalToast(sendErrorMessage(error, t), undefined, "error"),
		);
	}, [addOnLink, canSend, key, noFeedback, owner, publishedSlug, send, stamp, t]);
	const add = useCallback((target: FileAnnotationTarget, feedback: string, then: ArtifactCommentThen = "note") => addAt(artifactCommentPlace(target), feedback, then), [addAt]);

	const { client, edit, remove, reply, setStatus } = link;
	const keptHere = publishedSlug ? localThreads.filter((thread) => !thread.resolvedAt).length : 0;
	const emptyText = t("artifactComments.local.pointComment");
	const published = useMemo<PublishedThreads | null>(() => (publishedSlug ? {
		thread: (id) => snapshot?.threads.find((thread) => thread.id === id),
		actions: { edit, markSent, remove, reply, setStatus },
		viewer: snapshot?.you ?? { userId: "", isOwner: false },
		keptHere,
		// The moved threads show once the link is read again.
		moveHere: () => carryLocalThreads(client, publishedSlug, key, emptyText).finally(() => void refetch()),
	} : null), [client, edit, emptyText, keptHere, key, markSent, publishedSlug, refetch, remove, reply, setStatus, snapshot]);
	/** Resolves or reopens a thread, here or on the link. */
	const setResolved = useCallback((threadId: string, resolved: boolean) => {
		if (!publishedSlug) {
			useArtifactCommentsStore.getState().setThreadResolved(key, threadId, resolved);
			return;
		}
		void setStatus(threadId, resolved ? "resolved" : "open").catch(() => useUiStore.getState().showGlobalToast(t("artifactComments.actionFailed"), undefined, "error"));
	}, [key, publishedSlug, setStatus, t]);

	return { key, owner, comments, threads, add, addAt, canSend, checkedLines, noFeedback, send, published, setResolved };
}

export type ArtifactCommentQueue = ReturnType<typeof useArtifactCommentQueue>;

/** What to say when a send left threads in the chat box. */
export function sendOutcomeKey(outcome: "tooLong" | "waiting"): "artifactComments.local.tooLong" | "artifactComments.local.waiting" {
	return outcome === "waiting" ? "artifactComments.local.waiting" : "artifactComments.local.tooLong";
}

/** Comment boxes as note boxes: a comment becomes a thread on the file; Escape drops the box's text. */
export function useQueuedArtifactAnnotation(annotation: FileAnnotationModel, queue: ArtifactCommentQueue, enabled = true): FileAnnotationModel {
	const { add, canSend } = queue;
	return useMemo<FileAnnotationModel>(() => {
		if (!enabled) return annotation;
		const keep = (target: ActiveFileAnnotationTarget, text: string, then: ArtifactCommentThen = "note") => {
			add(target, text, then);
			annotation.cancel(target);
		};
		return {
			...annotation,
			add: (target, text) => keep(target, text),
			addToChat: (target, text) => keep(target, text, "chat"),
			sendInChat: (target, text) => keep(target, text, "send"),
			sendInChatDisabled: !canSend,
			// Every way a box would send leaves its note on the file instead.
			submit: async (target, text) => {
				if (target) {
					keep(target, text ?? annotation.draftFor(target));
					return;
				}
				// Every written box; an empty one opened last is not a note yet.
				for (const open of annotation.targets) {
					const draft = annotation.draftFor(open);
					if (draft.trim()) keep(open, draft);
				}
			},
		};
	}, [add, annotation, canSend, enabled]);
}
