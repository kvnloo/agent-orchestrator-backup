import { createContext, useContext } from "react";

/**
 * The viewer's bar at the bottom of an artifact (its zoom controls), which a
 * file's comment threads join: `start`, ahead of the zoom controls, takes the
 * threads list; `end`, after them, takes Send in chat. `setThreads` says they
 * are there, so the bar shows and stays shown. Unset where the viewer has no
 * bar: the threads draw a bar of their own.
 */
export type ArtifactBar = { start: HTMLElement | null; end: HTMLElement | null; setThreads: (shown: boolean) => void };

export const ArtifactBarContext = createContext<ArtifactBar | null>(null);

export function useArtifactBar(): ArtifactBar | null {
	return useContext(ArtifactBarContext);
}
