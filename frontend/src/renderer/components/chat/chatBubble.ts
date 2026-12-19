import { createContext } from "react";
import { cssEase, EASE_OUT, MOTION_MS } from "../../lib/motion";

/**
 * The user's message bubble shape (the chat's own radius, --radius-chat-bubble, and leading tokens).
 * A tagged message's dashed box and a mention's focused steer draw with it
 * too, so they read as the same shape as an ordinary message. `chat-bubble`
 * gives them the bubble's text size, line height and (Interface v2) padding in
 * the timeline, which styles.css sets for the bubble (`.cursor-chat-human-message`).
 */
export const CHAT_BUBBLE_SHAPE = "chat-bubble rounded-(--radius-chat-bubble) px-3 py-2.5 text-sm leading-body-md";

/**
 * A chat whose messages always go straight to the agent (a bot's): one sent while
 * it works steers the turn under way, and the composer offers no queue. A draft
 * that cannot steer still queues, since it has no other way in.
 */
export const SendsDirectly = createContext(false);

/** The agent's reply in a chat drawn as bubbles: the user's bubble shape, on the left, in a quieter fill (styles.css). */
export const REPLY_BUBBLE_CLASS = `chat-reply-bubble w-fit max-w-[min(78%,560px)] break-words text-foreground ${CHAT_BUBBLE_SHAPE}`;

/** What a bubble keeps at full width: blocks that fill their box on purpose. */
const FULL_WIDTH_CONTENT = "pre, table, img, video, canvas, iframe, [data-bubble-part='table']";

/**
 * Shrinks a bubble to its longest line. A box that is as wide as it can be
 * keeps that width once its text wraps, so the longest line ends well short of
 * the right edge and the bubble carries an empty strip. The width is measured
 * from where the text really ends (every line the text nodes lay out), plus the
 * bubble's own padding and border.
 */
function shrinkToText(el: HTMLElement) {
	el.style.width = "";
	if (el.querySelector(FULL_WIDTH_CONTENT)) return;
	const box = el.getBoundingClientRect();
	const style = getComputedStyle(el);
	const edge = (Number.parseFloat(style.paddingRight) || 0) + (Number.parseFloat(style.borderRightWidth) || 0);
	const range = document.createRange();
	const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
	let right = 0;
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (!node.nodeValue?.trim()) continue;
		range.selectNodeContents(node);
		for (const line of range.getClientRects()) {
			if (line.width > 0) right = Math.max(right, line.right);
		}
	}
	if (right === 0) return;
	// A pixel to spare so the text never re-wraps at the width it was measured at.
	const width = Math.ceil(right - box.left + edge) + 1;
	if (width >= box.width - 1) return;
	el.style.width = `${width}px`;
	// Balanced wrapping can break the text differently at the narrower width. A line
	// more would change the bubble's height, and the resize that follows would undo
	// this and redo it, so the bubble (and the chat under it) jumps a line up and
	// down while text arrives. Then it keeps the width its text took on its own.
	if (el.getBoundingClientRect().height > box.height + 0.5) el.style.width = "";
}

/**
 * Ref for a bubble in a chat drawn as bubbles: keeps it as wide as its longest
 * line (see shrinkToText), and again whenever the bubble or the column it sits
 * in changes size (text arriving, the window resizing).
 */
export function tightBubbleRef(el: HTMLElement | null) {
	if (!el) return;
	let frame = 0;
	const fit = () => {
		frame = 0;
		shrinkToText(el);
	};
	// A bubble whose text just finished streaming pulls in to its longest line
	// smoothly; one read from history is simply drawn at that width.
	if (el.hasAttribute(STREAMED) && canMove(el)) {
		el.removeAttribute(STREAMED);
		const before = el.getBoundingClientRect().width;
		fit();
		const after = el.getBoundingClientRect().width;
		if (Math.abs(before - after) > 0.5) el.animate([{ width: `${before}px` }, { width: `${after}px` }], BUBBLE_MOTION);
	} else {
		fit();
	}
	const observer = new ResizeObserver(() => {
		if (!frame) frame = requestAnimationFrame(fit);
	});
	observer.observe(el);
	if (el.parentElement) observer.observe(el.parentElement);
	return () => {
		observer.disconnect();
		cancelAnimationFrame(frame);
		el.style.width = "";
	};
}

/** Marks a bubble that text streamed into, so tightBubbleRef eases its width in once it is done. */
const STREAMED = "data-bubble-streamed";
const BUBBLE_MOTION: KeyframeAnimationOptions = { duration: MOTION_MS.normal, easing: cssEase(EASE_OUT) };

function canMove(el: HTMLElement): boolean {
	return typeof el.animate === "function" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Ref for the reply bubble text is streaming into: a new line opens smoothly,
 * the bubble's height gliding from where it was rather than jumping a line at a
 * time. The text under the moving edge is clipped until the bubble reaches it.
 * Only growth glides; anything else lands as it is.
 */
export function streamingBubbleRef(el: HTMLElement | null) {
	if (!el || !canMove(el)) return;
	el.setAttribute(STREAMED, "");
	const style = getComputedStyle(el);
	const borders = (Number.parseFloat(style.borderTopWidth) || 0) + (Number.parseFloat(style.borderBottomWidth) || 0);
	// scrollHeight is the text's own height (and padding) even while the box is held shorter.
	const natural = () => el.scrollHeight + borders;
	let target = natural();
	let frame = 0;
	let glide: Animation | undefined;
	const check = () => {
		frame = 0;
		const next = natural();
		if (Math.abs(next - target) < 0.5) return;
		const grows = next > target;
		target = next;
		const from = el.getBoundingClientRect().height;
		glide?.cancel();
		glide = undefined;
		if (!grows || next - from < 0.5) {
			el.style.overflowY = "";
			return;
		}
		el.style.overflowY = "clip";
		const running = el.animate([{ height: `${from}px` }, { height: `${next}px` }], BUBBLE_MOTION);
		glide = running;
		running.onfinish = () => {
			if (glide !== running) return;
			glide = undefined;
			el.style.overflowY = "";
		};
	};
	const observer = new MutationObserver(() => {
		if (!frame) frame = requestAnimationFrame(check);
	});
	observer.observe(el, { childList: true, subtree: true, characterData: true });
	// Done streaming, the bubble keeps any glide under way, so the last line still settles.
	return () => {
		observer.disconnect();
		cancelAnimationFrame(frame);
	};
}
