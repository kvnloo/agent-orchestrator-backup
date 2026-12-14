import { useMemo } from "react";
import type { ArtifactCommentPlace } from "../../../shared/artifact-comment-batch";
import { artifactCommentAnchorKind, type ArtifactCommentAnchor, type ArtifactCommentThread } from "../../../shared/artifact-comments";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import type { ArtifactCommentChat } from "./ArtifactCommentsPanel";
import type { ArtifactCommentsSendTarget } from "./SendThreadToAgentDialog";

/** Where a published comment is, as a note in the chat box tells the agent. */
export function publishedCommentPlace(anchor: ArtifactCommentAnchor): ArtifactCommentPlace {
	const kind = artifactCommentAnchorKind(anchor);
	if (kind === "image" || kind === "video") return { kind: "media", anchor };
	if (kind === "lines" && anchor.lines) return { kind: "line", line: anchor.lines.start, ...(anchor.lines.end > anchor.lines.start ? { endLine: anchor.lines.end } : {}), ...(anchor.excerpt ? { code: anchor.excerpt } : {}) };
	return anchor.excerpt.trim() ? { kind: "selection", quote: anchor.excerpt } : { kind: "file" };
}

/**
 * Add to chat for a published file's comments: a comment goes in the
 * session's chat box as a note on the file, and is tagged In chat while it
 * waits there. None without the session that made the file.
 */
export function usePublishedCommentChat(target: ArtifactCommentsSendTarget | undefined, threads: readonly ArtifactCommentThread[] | undefined): ArtifactCommentChat | null {
	const key = target ? artifactCommentsKey(target.session.id, target.path, target.hostId) : null;
	const queued = useArtifactCommentsStore((state) => (key ? state.pending[key]?.comments : undefined));
	return useMemo(() => {
		if (!target || !key) return null;
		const inChat = new Set((queued ?? []).flatMap((note) => (note.commentId && !note.threadId ? [note.commentId] : [])));
		return {
			inChat: (commentId) => inChat.has(commentId),
			addToChat: (threadId, commentId) => {
				if (inChat.has(commentId)) return;
				const thread = threads?.find((item) => item.id === threadId);
				const comment = thread?.comments.find((item) => item.id === commentId);
				if (!thread || !comment) return;
				useArtifactCommentsStore.getState().add(key, { sessionId: target.session.id, hostId: target.hostId, path: target.path, name: target.name }, {
					place: publishedCommentPlace(thread.anchor),
					feedback: comment.body,
					commentId,
				});
			},
		};
	}, [key, queued, target, threads]);
}
