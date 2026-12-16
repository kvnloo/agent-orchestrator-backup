import { createContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	artifactCommentAnchorKey,
	placeCommentsPopover,
	type ArtifactCommentAnchor,
	type ArtifactCommentThread,
	type CommentsSelectionRect,
} from "../../../shared/artifact-comments";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { useArtifactCommentsStore, type PendingArtifactComment } from "../../stores/artifact-comments-store";
import { ArtifactCommentsMedia } from "./ArtifactCommentsMedia";
import { ArtifactNoteBox } from "./ArtifactNoteBox";
import { ShownLocalNote, useDismissShown } from "./LocalArtifactComments";

/**
 * The artifact view's comment list, for its image or video: present, the
 * file's media takes comments on a point, a box or a moment of it.
 */
export const LocalMediaCommentsContext = createContext<ArtifactCommentQueue | null>(null);

// The box itself takes the stage's width less its margins, at most its own: never wider than a narrow pane.
const BOX_CLASS = "absolute right-2 z-overlay flex w-80 max-w-[calc(100%-1rem)] flex-col";

/** An unsent comment drawn as an open thread of one, so the media draws its pin, box or seek-bar badge. */
function asThread(comment: PendingArtifactComment): ArtifactCommentThread | null {
	if (comment.place.kind !== "media") return null;
	return {
		id: comment.id,
		version: 0,
		status: "open",
		anchor: comment.place.anchor,
		createdAt: comment.createdAt,
		updatedAt: comment.createdAt,
		resolvedBy: null,
		resolvedAt: null,
		sentToAgentAt: null,
		sentToAgentCount: 0,
		comments: [{ id: comment.id, threadId: comment.id, author: { id: null, name: "" }, clientId: "", body: comment.feedback, createdAt: comment.createdAt, editedAt: null, deleted: false }],
	};
}

/**
 * An image or video artifact that is not published, taking comments the way a
 * published one does, in comment mode (the header's Comments button): a
 * click is a point, a drag a box (on a video, at its current moment). The
 * Add to chat box opens beside it; added notes show as numbered pins (on a
 * video, badges on its seek bar), and a pin opens its note to change or
 * remove, in or out of comment mode. Esc leaves comment mode.
 */
export function LocalArtifactMediaComments({ active, crossOrigin, kind, onError, positionKey, queue, src, title }: {
	active?: boolean;
	crossOrigin?: "anonymous" | "use-credentials";
	kind: "image" | "video";
	onError?: () => void;
	positionKey?: string;
	queue: ArtifactCommentQueue;
	src: string;
	title: string;
}) {
	const { t } = useTranslation();
	const { addAt, canSend, comments, key } = queue;
	const threads = useMemo(() => comments.flatMap((comment) => asThread(comment) ?? []), [comments]);
	const [picked, setPicked] = useState<ArtifactCommentAnchor | null>(null);
	const [selection, setSelection] = useState<CommentsSelectionRect | null>(null);
	const toggleShown = useArtifactCommentsStore((state) => state.toggleShown);
	const picking = useArtifactCommentsStore((state) => state.pickingFor === key);
	// Esc leaves comment mode once no new comment's box is open (its box closes on Esc first).
	useEffect(() => {
		if (!picking || picked) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			useArtifactCommentsStore.getState().setPicking(null);
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [picked, picking]);
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === key ? state.shown.id : null));
	// The comment whose popover is open, from its pin or the file's list; a new comment's box comes first.
	const shownIndex = !picked && shownId ? comments.findIndex((comment) => comment.id === shownId && comment.place.kind === "media") : -1;
	const shown = shownIndex >= 0 ? comments[shownIndex]! : null;
	const shownAnchor = shown?.place.kind === "media" ? shown.place.anchor : null;
	const stageRef = useRef<HTMLDivElement>(null);
	const cardRef = useRef<HTMLDivElement>(null);
	const [placement, setPlacement] = useState<{ top: number; maxHeight: number } | null>(null);
	useLayoutEffect(() => {
		const stage = stageRef.current;
		const card = cardRef.current;
		if ((!picked && !shown) || !stage || !card) return setPlacement(null);
		const place = () => {
			// The selection is measured on screen, where a zoomed file is scaled; the box is placed
			// inside the stage, which is not: the selection is brought back to the stage's scale.
			const onScreen = stage.getBoundingClientRect().height;
			const scale = onScreen > 0 && stage.clientHeight > 0 ? onScreen / stage.clientHeight : 1;
			const local = selection && scale !== 1 ? { top: selection.top / scale, bottom: selection.bottom / scale } : selection;
			setPlacement(placeCommentsPopover(local, stage.clientHeight, card.offsetHeight));
		};
		place();
		// The box grows as its comment wraps, and the stage with the pane: placed again so it stays in.
		if (typeof ResizeObserver === "undefined") return;
		const resized = new ResizeObserver(place);
		resized.observe(card);
		resized.observe(stage);
		return () => resized.disconnect();
	}, [picked, selection, shown]);
	useDismissShown(cardRef, Boolean(shown));
	const close = () => setPicked(null);
	const atAnchors = (anchorKeys: readonly string[]) => comments.filter((item) => item.place.kind === "media" && anchorKeys.includes(artifactCommentAnchorKey(item.place.anchor)));
	return (
		<div className="relative size-full min-h-0 min-w-0" ref={stageRef}>
			<ArtifactCommentsMedia
				active={active}
				autoPlay={kind === "video"}
				crossOrigin={crossOrigin}
				kind={kind}
				onError={onError}
				// Only in comment mode does a click or drag open a new comment.
				onPick={picking ? setPicked : undefined}
				// A comment's own pin or badge opens its popover. One that stands for more
				// threads (the same point, or about the same moment) opens each in turn, then closes.
				onSelect={(anchorKey, anchorKeys = [anchorKey]) => {
					const here = atAnchors(anchorKeys);
					if (here.length === 0) return;
					const at = here.findIndex((item) => item.id === shownId);
					if (at < 0 || at + 1 >= here.length) toggleShown(key, here[at < 0 ? 0 : at]!.id);
					else toggleShown(key, here[at + 1]!.id);
				}}
				onSelection={setSelection}
				picked={picked}
				positionKey={positionKey}
				selected={picked ? artifactCommentAnchorKey(picked) : shownAnchor ? artifactCommentAnchorKey(shownAnchor) : null}
				src={src}
				pinText={(anchorKey) => {
					// The thread's number among the open threads, as the file's thread list shows it, with a + when more share the point.
					const here = atAnchors([anchorKey]);
					return here.length > 0 ? `${comments.indexOf(here[0]!) + 1}${here.length > 1 ? "+" : ""}` : undefined;
				}}
				threads={threads}
				title={title}
				tone="note"
			/>
			{picked || shown ? (
				<div
					className={BOX_CLASS}
					data-artifact-comment-ui=""
					data-testid={picked ? "local-media-comment-card" : undefined}
					ref={cardRef}
					style={placement ? { top: placement.top, maxHeight: placement.maxHeight } : { top: 8 }}
				>
					{picked ? (
						<ArtifactNoteBox
							className="w-full"
							key={artifactCommentAnchorKey(picked)}
							label={t("chat.annotation.commentLabel")}
							onAdd={(text) => {
								addAt({ kind: "media", anchor: picked }, text);
								close();
							}}
							onAddToChat={(text) => {
								addAt({ kind: "media", anchor: picked }, text, "chat");
								close();
							}}
							onClose={close}
							onSendInChat={(text) => {
								addAt({ kind: "media", anchor: picked }, text, "send");
								close();
							}}
							sendDisabled={!canSend}
						/>
					) : shown ? <ShownLocalNote className="w-full" comment={shown} key={shown.id} queue={queue} /> : null}
				</div>
			) : null}
		</div>
	);
}
