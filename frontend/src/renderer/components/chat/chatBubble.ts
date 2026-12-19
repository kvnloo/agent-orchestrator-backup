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
	fit();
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

const BUBBLE_MOTION: KeyframeAnimationOptions = { duration: MOTION_MS.normal, easing: cssEase(EASE_OUT) };

function canMove(el: HTMLElement): boolean {
	return typeof el.animate === "function" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** How far the words of a streaming bubble fade in ahead of its moving edge. */
const WORDS_FADE = 16;

/** How far in from its right edge a bubble is drawn right now, from the clip a width glide holds. */
function clippedRight(el: HTMLElement): number {
	const match = /^inset\(\S+ (-?[\d.]+)px/.exec(getComputedStyle(el).clipPath);
	return match ? Number.parseFloat(match[1]!) : 0;
}

/**
 * Ref for the reply bubble text is streaming into, so it grows smoothly:
 * - Width: the bubble takes its new width at once (its text never re-wraps for
 *   the motion), and a clip on its right edge glides from where it was drawn to
 *   the new edge, uncovering the new words as it goes. Paint only; nothing moves.
 * - Height: a new line opens with the bubble's height gliding from where it was,
 *   the text under the moving edge clipped until the bubble reaches it.
 * Only growth glides; anything else lands as it is.
 */
export function streamingBubbleRef(el: HTMLElement | null) {
	if (!el || !canMove(el)) return;
	const style = getComputedStyle(el);
	const borders = (Number.parseFloat(style.borderTopWidth) || 0) + (Number.parseFloat(style.borderBottomWidth) || 0);
	// scrollHeight is the text's own height (and padding) even while the box is held shorter.
	const naturalHeight = () => el.scrollHeight + borders;
	let height = naturalHeight();
	let width = el.getBoundingClientRect().width;
	let frame = 0;
	let tall: Animation | undefined;
	let wide: Animation | undefined;
	let words: Animation | undefined;
	const clearWordsMask = () => {
		const body = el.firstElementChild as HTMLElement | null;
		if (!body) return;
		body.style.maskImage = "";
		body.style.maskRepeat = "";
	};
	const glideHeight = () => {
		const next = naturalHeight();
		if (Math.abs(next - height) < 0.5) return;
		const grows = next > height;
		height = next;
		const from = el.getBoundingClientRect().height;
		tall?.cancel();
		tall = undefined;
		if (!grows || next - from < 0.5) {
			el.style.overflowY = "";
			return;
		}
		el.style.overflowY = "clip";
		const running = el.animate([{ height: `${from}px` }, { height: `${next}px` }], BUBBLE_MOTION);
		tall = running;
		running.onfinish = () => {
			if (tall !== running) return;
			tall = undefined;
			el.style.overflowY = "";
		};
	};
	const glideWidth = () => {
		const next = el.getBoundingClientRect().width;
		if (Math.abs(next - width) < 0.5) return;
		// Where the edge is drawn now: the old width, less what a glide under way still hides.
		const shown = width - (wide ? clippedRight(el) : 0);
		width = next;
		wide?.cancel();
		wide = undefined;
		words?.cancel();
		words = undefined;
		const hidden = next - shown;
		if (hidden < 0.5) {
			clearWordsMask();
			return;
		}
		const corners = getComputedStyle(el);
		const round = `round ${corners.borderTopLeftRadius} ${corners.borderTopRightRadius} ${corners.borderBottomRightRadius} ${corners.borderBottomLeftRadius}`;
		const running = el.animate([{ clipPath: `inset(0px ${hidden}px 0px 0px ${round})` }, { clipPath: `inset(0px 0px 0px 0px ${round})` }], BUBBLE_MOTION);
		wide = running;
		running.onfinish = () => {
			if (wide === running) wide = undefined;
		};
		// The words keep the bubble's padding from its moving edge and fade in over
		// their last few pixels, so a letter is never cut off hard at the edge.
		const body = el.childElementCount === 1 ? (el.firstElementChild as HTMLElement) : null;
		if (!body) return;
		const bodyWidth = body.getBoundingClientRect().width;
		body.style.maskImage = `linear-gradient(to right, #000 calc(100% - ${WORDS_FADE}px), transparent)`;
		body.style.maskRepeat = "no-repeat";
		const reveal = body.animate(
			[{ maskSize: `${Math.max(0, bodyWidth - hidden)}px 100%` }, { maskSize: `${bodyWidth + WORDS_FADE}px 100%` }],
			BUBBLE_MOTION,
		);
		words = reveal;
		reveal.onfinish = () => {
			if (words !== reveal) return;
			words = undefined;
			clearWordsMask();
		};
	};
	const check = () => {
		frame = 0;
		glideWidth();
		glideHeight();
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
