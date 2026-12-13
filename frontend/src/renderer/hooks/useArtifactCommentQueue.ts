import { useCallback, useEffect, useMemo } from "react";
import type { ArtifactCommentPlace } from "../../shared/artifact-comment-batch";
import type { FileAnnotationTarget } from "../../shared/file-annotations";
import type { ActiveFileAnnotationTarget, FileAnnotationModel } from "../components/WorkspaceDiffView";
import { artifactCommentsKey, useArtifactCommentsStore, usePendingArtifactComments } from "../stores/artifact-comments-store";
import { heldArtifactNoteIds } from "../components/chat/ArtifactNotesCards";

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
 * The notes on one artifact waiting in its session's chat box, and what can
 * be done with them here: add one, change or remove one. They go to the
 * agent with the session's next chat message.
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
	const comments = usePendingArtifactComments(key);
	const stamp = artifact?.version;
	// Comments kept before AO tracked the file, or on a path it was renamed from, move to the file's own list.
	const previousPaths = (artifact?.previousPaths ?? []).join("\u0000");
	const pathShared = Boolean(artifact?.pathShared);
	useEffect(() => {
		const from = [...(pathShared ? [] : [path]), ...(previousPaths ? previousPaths.split("\u0000") : [])].map((other) => artifactCommentsKey(sessionId, other, hostId));
		useArtifactCommentsStore.getState().adopt(key, { sessionId, hostId, artifactId, path, name }, artifactId ? from : []);
	}, [artifactId, hostId, key, name, path, pathShared, previousPaths, sessionId]);

	/**
	 * Adds a note on `place` to the chat box. A note on a part of the file can
	 * be that part alone, as a chat annotation can; one on the whole file
	 * needs a comment.
	 */
	const owner = useMemo(() => ({ sessionId, hostId, artifactId, path, name }), [artifactId, hostId, name, path, sessionId]);
	const addAt = useCallback((place: ArtifactCommentPlace, feedback: string) => {
		if (place.kind === "file" && !feedback.trim()) return;
		useArtifactCommentsStore.getState().add(key, owner, { place, feedback: feedback.trim(), ...(stamp ? { stamp } : {}) });
	}, [key, owner, stamp]);
	const add = useCallback((target: FileAnnotationTarget, feedback: string) => addAt(artifactCommentPlace(target), feedback), [addAt]);
	const update = useCallback((id: string, feedback: string) => {
		const state = useArtifactCommentsStore.getState();
		// A message whose outcome is not known yet carried this note as it was: it may
		// have arrived so, and a retry sends it so. The change goes as a new note.
		if (heldArtifactNoteIds(sessionId, hostId).has(id)) {
			const held = state.pending[key]?.comments.find((comment) => comment.id === id);
			if (held && held.feedback !== feedback.trim()) state.add(key, owner, { place: held.place, feedback: feedback.trim(), ...(stamp ? { stamp } : {}) });
			return;
		}
		state.update(key, id, feedback.trim());
	}, [hostId, key, owner, sessionId, stamp]);
	const remove = useCallback((id: string) => useArtifactCommentsStore.getState().remove(key, id), [key]);

	return { key, comments, add, addAt, update, remove };
}

export type ArtifactCommentQueue = ReturnType<typeof useArtifactCommentQueue>;

/**
 * An artifact's comment boxes as Add to chat boxes: a box's note goes to the
 * chat box and the box closes. Nothing is sent from the file itself; the
 * notes go with the session's next chat message. Closing a box (Escape)
 * drops what it held.
 */
export function useQueuedArtifactAnnotation(annotation: FileAnnotationModel, queue: ArtifactCommentQueue, enabled = true): FileAnnotationModel {
	const { add } = queue;
	return useMemo<FileAnnotationModel>(() => {
		if (!enabled) return annotation;
		const keep = (target: ActiveFileAnnotationTarget, text: string) => {
			add(target, text);
			annotation.cancel(target);
		};
		return {
			...annotation,
			add: keep,
			// Every way a box would send adds its note to the chat box instead.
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
