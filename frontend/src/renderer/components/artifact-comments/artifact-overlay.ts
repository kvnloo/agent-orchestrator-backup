import { createContext, useContext } from "react";

type Point = { x: number; y: number };
type Bounds = { left: number; top: number; right: number; bottom: number };

/**
 * Where an artifact's comment popovers and boxes go: the document's body, or
 * inside a modal dialog that shows the artifact, which would take no clicks
 * or focus outside it. A dialog places itself with a transform, so a fixed
 * box inside it is placed from the dialog's corner, not the window's, and
 * is cut off at its edges: `origin` is that corner and `bounds` the area a
 * box shows in, both in window coordinates.
 */
export type ArtifactOverlay = { container: HTMLElement; origin: () => Point; bounds: () => Bounds };

export const ArtifactOverlayContext = createContext<ArtifactOverlay | null>(null);

let windowOverlay: ArtifactOverlay | undefined;

export function useArtifactOverlay(): ArtifactOverlay {
	return useContext(ArtifactOverlayContext) ?? (windowOverlay ??= {
		container: document.body,
		origin: () => ({ x: 0, y: 0 }),
		bounds: () => ({ left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }),
	});
}

/** An overlay in `layer`, inside `element` (a dialog's content), whose fixed children are placed from its padding box. */
export function overlayInside(layer: HTMLElement, element: HTMLElement): ArtifactOverlay {
	const padding = (): Bounds => {
		const box = element.getBoundingClientRect();
		const left = box.left + element.clientLeft;
		const top = box.top + element.clientTop;
		return { left, top, right: left + element.clientWidth, bottom: top + element.clientHeight };
	};
	return {
		container: layer,
		origin: () => {
			const { left, top } = padding();
			return { x: left, y: top };
		},
		bounds: padding,
	};
}

/**
 * Where a box of `width` × `height` goes beside `anchor` (window
 * coordinates): under it, or above it without room there, kept inside the
 * overlay's bounds. Returned as the box's fixed `top` and `left` in the overlay.
 */
export function placeBeside(overlay: ArtifactOverlay, anchor: { top: number; bottom: number; left: number }, width: number, height: number, gap: number): { top: number; left: number } {
	const area = overlay.bounds();
	const origin = overlay.origin();
	const below = anchor.bottom + gap;
	const top = below + height <= area.bottom - gap ? below : Math.max(area.top + gap, anchor.top - gap - height);
	// Too wide for the area, it keeps its left edge, where text starts.
	const left = Math.max(area.left + gap, Math.min(anchor.left, area.right - width - gap));
	return { top: top - origin.y, left: left - origin.x };
}
