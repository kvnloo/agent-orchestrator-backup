import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { useArtifactZoomController, useArtifactZoomState } from "../../lib/artifact-zoom";
import { cn } from "../../lib/utils";
import { useArtifactCommentsStore, usePendingArtifactComments, type PendingArtifactComment } from "../../stores/artifact-comments-store";
import { Pressable } from "../ui/pressable";
import { ArtifactCommentsCountButton } from "./ArtifactCommentsCountButton";
import { ArtifactNoteBox } from "./ArtifactNoteBox";
import { placeBeside, useArtifactOverlay } from "./artifact-overlay";

const HIGHLIGHT_NAME = "artifact-comment-pending";

type HighlightRegistry = { delete: (name: string) => void; set: (name: string, highlight: unknown) => void };

function highlights(): { Highlight?: new (...ranges: Range[]) => unknown; registry?: HighlightRegistry } {
	const api = globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown; CSS?: { highlights?: HighlightRegistry } };
	return { Highlight: api.Highlight, registry: api.CSS?.highlights };
}

/**
 * The first range in `container` whose text reads as `quote`, ignoring
 * whitespace: the text a reader selected, found again in the page. A
 * selection's text and the page's differ only in the spaces and line breaks
 * between blocks, so those are left out of the match.
 */
export function findQuoteRange(container: HTMLElement, quote: string, index?: QuoteIndex): Range | null {
	const wanted = quote.replace(/\s+/g, "");
	if (!wanted) return null;
	const { at, text } = index ?? quoteIndex(container);
	const start = text.indexOf(wanted);
	if (start < 0) return null;
	const first = at[start]!;
	const last = at[start + wanted.length - 1]!;
	const range = document.createRange();
	range.setStart(first.node, first.offset);
	range.setEnd(last.node, last.offset + 1);
	return range;
}

/** The container's text without whitespace, and where each character came from. */
export type QuoteIndex = { text: string; at: { node: Text; offset: number }[] };

/** Built once to find several quotes in the same text (findQuoteRange). */
export function quoteIndex(container: HTMLElement): QuoteIndex {
	const at: { node: Text; offset: number }[] = [];
	let text = "";
	const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
		if (node.parentElement?.closest("[data-artifact-comment-ui]")) continue;
		const value = node.data;
		for (let index = 0; index < value.length; index += 1) {
			if (/\s/.test(value[index]!)) continue;
			text += value[index];
			at.push({ node, offset: index });
		}
	}
	return { text, at };
}

/** Inside the comments' own pins, popover or bar, which are not the page's text. */
function ownUi(node: Node): boolean {
	const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
	return Boolean(element?.closest("[data-artifact-comment-ui]"));
}

/**
 * A note already added, opened from its pin: the Add to chat box again, with
 * its comment to change (Save) or a bin that removes it. Esc, or a press
 * elsewhere, closes it as it was.
 */
export function ShownLocalNote({ comment, queue }: { comment: PendingArtifactComment; queue: ArtifactCommentQueue }) {
	const { t } = useTranslation();
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	const close = () => setShown(null);
	return (
		<ArtifactNoteBox
			initialText={comment.feedback}
			label={t("chat.annotation.commentLabel")}
			onAdd={(text) => {
				queue.update(comment.id, text);
				close();
			}}
			onClose={close}
			onRemove={() => {
				queue.remove(comment.id);
				close();
			}}
			quote={comment.place.kind === "selection" ? comment.place.quote : undefined}
			requireText={comment.place.kind === "file"}
		/>
	);
}

/** Closes the open comment popover on Esc or a press outside it. */
export function useDismissShown(cardRef: RefObject<HTMLElement | null>, open: boolean) {
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	useEffect(() => {
		if (!open) return;
		// A dialog over it is its own: Esc and presses there leave the popover open.
		// The dialog it is shown in (a preview, full screen) is not one of those.
		const inDialog = (target: EventTarget | null) => {
			const dialog = target instanceof Element ? target.closest("[role='dialog'], [role='alertdialog']") : null;
			return Boolean(dialog && !(cardRef.current && dialog.contains(cardRef.current)));
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || inDialog(event.target)) return;
			event.preventDefault();
			setShown(null);
		};
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target as Element | null;
			if (cardRef.current?.contains(target) || target?.closest?.("[data-artifact-comment-ui]") || inDialog(target)) return;
			setShown(null);
		};
		document.addEventListener("keydown", onKeyDown, true);
		document.addEventListener("pointerdown", onPointerDown, true);
		return () => {
			document.removeEventListener("keydown", onKeyDown, true);
			document.removeEventListener("pointerdown", onPointerDown, true);
		};
	}, [cardRef, open, setShown]);
}

const SHOWN_GAP = 6;

/** The popover of the comment shown on the rendered page: under its text, or above it without room, following it as the page scrolls. */
function ShownCommentPopover({ comment, queue, range }: { comment: PendingArtifactComment; queue: ArtifactCommentQueue; range: Range }) {
	const cardRef = useRef<HTMLDivElement>(null);
	const overlay = useArtifactOverlay();
	useDismissShown(cardRef, true);
	useLayoutEffect(() => {
		const card = cardRef.current;
		if (!card) return;
		const place = () => {
			const at = placeBeside(overlay, range.getBoundingClientRect(), card.offsetWidth, card.offsetHeight, SHOWN_GAP);
			card.style.top = `${at.top}px`;
			card.style.left = `${at.left}px`;
		};
		place();
		document.addEventListener("scroll", place, true);
		window.addEventListener("resize", place);
		return () => {
			document.removeEventListener("scroll", place, true);
			window.removeEventListener("resize", place);
		};
	}, [overlay, range]);
	return createPortal(
		<div
			className="fixed"
			data-artifact-comment-ui=""
			ref={cardRef}
			style={{ left: 0, top: 0, zIndex: "calc(var(--z-overlay) + 1)" }}
		>
			<ShownLocalNote comment={comment} queue={queue} />
		</div>,
		overlay.container,
	);
}

/**
 * Unsent comments on selected text, shown in the rendered file: the text keeps
 * a light tint and a numbered pin sits in the right margin beside it, until
 * the note goes with a chat message or is removed.
 */
export function LocalArtifactCommentMarks({ containerRef, queue }: { containerRef: RefObject<HTMLElement | null>; queue: ArtifactCommentQueue }) {
	const queueKey = queue.key;
	const comments = usePendingArtifactComments(queueKey);
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === queueKey ? state.shown.id : null));
	const [pins, setPins] = useState<{ id: string; number: number; top: number }[]>([]);
	// Each pinned comment's text in the page, for its popover.
	const [found, setFound] = useState<Map<string, Range>>(() => new Map());
	useLayoutEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		const quoted = comments.map((comment, index) => ({ comment, number: index + 1 })).filter(({ comment }) => comment.place.kind === "selection");
		const { Highlight, registry } = highlights();
		let frame = 0;
		const place = () => {
			// The page's text is read once for every comment.
			const index = quoted.length > 0 ? quoteIndex(container) : undefined;
			const found = quoted.flatMap(({ comment, number }) => {
				const range = comment.place.kind === "selection" ? findQuoteRange(container, comment.place.quote, index) : null;
				return range ? [{ id: comment.id, number, range }] : [];
			});
			if (Highlight && registry) {
				if (found.length > 0) registry.set(HIGHLIGHT_NAME, new Highlight(...found.map(({ range }) => range)));
				else registry.delete(HIGHLIGHT_NAME);
			}
			const box = container.getBoundingClientRect();
			setPins(found.map(({ id, number, range }) => ({ id, number, top: range.getBoundingClientRect().top - box.top + container.scrollTop })));
			setFound(new Map(found.map(({ id, range }) => [id, range])));
		};
		const later = () => {
			window.cancelAnimationFrame(frame);
			frame = window.requestAnimationFrame(place);
		};
		place();
		// The page renders after its text arrives, and reflows as the pane resizes.
		// Its own pins and popover changing do not move the text.
		const mutations = typeof MutationObserver === "undefined" || quoted.length === 0 ? null : new MutationObserver((list) => {
			if (list.some((mutation) => !ownUi(mutation.target))) later();
		});
		mutations?.observe(container, { childList: true, subtree: true, characterData: true });
		const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later);
		resize?.observe(container);
		return () => {
			window.cancelAnimationFrame(frame);
			mutations?.disconnect();
			resize?.disconnect();
			highlights().registry?.delete(HIGHLIGHT_NAME);
		};
	}, [comments, containerRef]);
	const container = containerRef.current;
	const shownIndex = shownId ? comments.findIndex((comment) => comment.id === shownId) : -1;
	const shownComment = shownIndex >= 0 ? comments[shownIndex]! : null;
	const shownRange = shownId ? found.get(shownId) : undefined;
	const popover = shownComment && shownRange ? <ShownCommentPopover comment={shownComment} key={shownId} queue={queue} range={shownRange} /> : null;
	// Text the file no longer has: the note still opens, at the bottom of the view.
	const lost = shownComment && !shownRange && shownComment.place.kind === "selection" ? <UnplacedNoteBox comment={shownComment} key={shownComment.id} queue={queue} /> : null;
	if (!container || pins.length === 0) return popover ?? lost;
	const marks = createPortal(
		<div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-0" data-artifact-comment-ui="">
			{pins.map((pin) => (
				<Pressable
					className="pointer-events-auto absolute right-2 flex size-5 items-center justify-center rounded-full rounded-bl-sm bg-logo-accent text-caption font-semibold text-logo-accent-foreground tabular-nums hover:bg-logo-accent-bright"
					key={pin.id}
					onClick={() => setShown({ key: queueKey, id: pin.id })}
					style={{ top: pin.top }}
					tabIndex={-1}
				>
					{pin.number}
				</Pressable>
			))}
			{popover}
		</div>,
		container,
	);
	return <>{marks}{lost}</>;
}

/**
 * A note with no place to show on the page (the whole file, a line, a picked
 * element with no text), opened from the chat box: its box floats at the
 * bottom of the view, above the zoom controls while the file can zoom.
 */
export function LocalUnplacedNote({ queue }: { queue: ArtifactCommentQueue }) {
	const { comments, key } = queue;
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === key ? state.shown.id : null));
	const shown = shownId ? comments.find((comment) => comment.id === shownId && (comment.place.kind === "file" || comment.place.kind === "line" || comment.place.kind === "described")) : undefined;
	return shown ? <UnplacedNoteBox comment={shown} key={shown.id} queue={queue} /> : null;
}

/** An open note's box at the bottom of the view, for a note with no place to show beside. */
function UnplacedNoteBox({ comment, queue }: { comment: PendingArtifactComment; queue: ArtifactCommentQueue }) {
	const boxRef = useRef<HTMLDivElement>(null);
	useDismissShown(boxRef, true);
	const { available: zoomable } = useArtifactZoomState(useArtifactZoomController());
	return (
		<div className={cn("pointer-events-none absolute inset-x-0 z-10 flex justify-center px-3", zoomable ? "bottom-14" : "bottom-4")} data-artifact-comment-ui="">
			<div className="pointer-events-auto" ref={boxRef}>
				<ShownLocalNote comment={comment} queue={queue} />
			</div>
		</div>
	);
}

/**
 * The viewer header's Comments button for a file that is not published, with
 * the count of its notes waiting in the chat box. It turns comment mode on and off: only then
 * does selecting or clicking part of the file (a block or selected text of a
 * page, a point or box of an image or video) open a comment on it. The
 * published file's own button (ArtifactCommentsButton) shows once it is shared.
 */
export function LocalArtifactCommentsButton({ queueKey }: { queueKey: string }) {
	const { t } = useTranslation();
	const count = usePendingArtifactComments(queueKey).length;
	const picking = useArtifactCommentsStore((state) => state.pickingFor === queueKey);
	const setPicking = useArtifactCommentsStore((state) => state.setPicking);
	const label = t(picking ? "artifactComments.local.pickOff" : "artifactComments.local.pickOn");
	return (
		<ArtifactCommentsCountButton
			count={count}
			countTestId="local-artifact-comments-count"
			label={count > 0 ? `${label} · ${t("artifactComments.local.buttonCount", { count })}` : label}
			onToggle={() => setPicking(picking ? null : queueKey)}
			pressed={picking}
			tooltip={label}
		/>
	);
}
