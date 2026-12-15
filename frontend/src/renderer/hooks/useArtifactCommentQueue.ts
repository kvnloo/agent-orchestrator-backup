import { useCallback, useEffect, useMemo } from "react";
import type { ArtifactCommentPlace } from "../../shared/artifact-comment-batch";
import type { FileAnnotationTarget } from "../../shared/file-annotations";
import type { ActiveFileAnnotationTarget, FileAnnotationModel } from "../components/WorkspaceDiffView";
import { artifactCommentsKey, useArtifactCommentsStore, useArtifactThreads, type PendingArtifactComment } from "../stores/artifact-comments-store";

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

/**
 * The comment threads on one unpublished artifact, and what can be done with
 * them here: start one on a place, as a note on the file, or on the file and
 * in the session's chat box at once. `comments` is the open threads as the
 * pins show them: each thread's place and first comment, by the thread's id.
 */
export function useArtifactCommentQueue({ artifact, hostId, name, path, sessionId }: {
	/** Who the file is beyond its path: its identity, which a rename keeps, and its version. */
	artifact?: ArtifactIdentity;
	hostId?: string;
	name: string;
	path: string;
	sessionId: string;
}) {
	const artifactId = artifact?.id || undefined;
	const key = artifactCommentsKey(sessionId, path, hostId, artifactId);
	const threads = useArtifactThreads(key);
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

	/**
	 * Starts a thread on `place`, a pin on the file, and with `toChat` puts it
	 * in the chat box too. A thread on a part of the file can be that part
	 * alone; one on the whole file needs a comment.
	 */
	const owner = useMemo(() => ({ sessionId, hostId, artifactId, path, name }), [artifactId, hostId, name, path, sessionId]);
	const addAt = useCallback((place: ArtifactCommentPlace, feedback: string, toChat = false) => {
		if (place.kind === "file" && !feedback.trim()) return;
		const state = useArtifactCommentsStore.getState();
		const id = state.addThread(key, owner, { place, body: feedback.trim(), ...(stamp ? { stamp } : {}) });
		if (toChat) state.addThreadToChat(key, id);
	}, [key, owner, stamp]);
	const add = useCallback((target: FileAnnotationTarget, feedback: string, toChat = false) => addAt(artifactCommentPlace(target), feedback, toChat), [addAt]);

	return { key, owner, comments, threads, add, addAt };
}

export type ArtifactCommentQueue = ReturnType<typeof useArtifactCommentQueue>;

/**
 * An artifact's comment boxes as note boxes: a box's note becomes a thread on
 * the file (and, from Add to chat, a note in the chat box) and the box
 * closes. Nothing is sent from the file itself; notes in the chat box go with
 * the session's next chat message. Closing a box (Escape) drops what it held.
 */
export function useQueuedArtifactAnnotation(annotation: FileAnnotationModel, queue: ArtifactCommentQueue, enabled = true): FileAnnotationModel {
	const { add } = queue;
	return useMemo<FileAnnotationModel>(() => {
		if (!enabled) return annotation;
		const keep = (target: ActiveFileAnnotationTarget, text: string, toChat = false) => {
			add(target, text, toChat);
			annotation.cancel(target);
		};
		return {
			...annotation,
			add: (target, text) => keep(target, text),
			addToChat: (target, text) => keep(target, text, true),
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
	}, [add, annotation, enabled]);
}
