import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useArtifactCommentQueue } from "../hooks/useArtifactCommentQueue";
import { useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { LocalMediaCommentsContext } from "./artifact-comments/LocalArtifactMediaComments";
import { SvgFileView } from "./SvgFileView";
import { TooltipProvider } from "./ui/tooltip";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';

function WithNotes({ notes }: { notes: boolean }) {
	const queue = useArtifactCommentQueue({ name: "logo.svg", path: "logo.svg", sessionId: "sess-svg" });
	return <TooltipProvider><LocalMediaCommentsContext.Provider value={queue}><SvgFileView content={SVG} notes={notes} path="logo.svg" /></LocalMediaCommentsContext.Provider></TooltipProvider>;
}

afterEach(() => {
	vi.restoreAllMocks();
	useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
});

describe("SvgFileView", () => {
	it("takes notes as an image does, in a box with a height of its own", () => {
		vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(10);
		vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(10);
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
		render(<WithNotes notes />);
		const view = screen.getByTestId("svg-note-view");
		// The picture fills it absolutely: without a height it would be drawn 0 px tall.
		expect(view.className).toContain("h-[70vh]");
		const picture = view.querySelector("img");
		expect(picture).toHaveAttribute("src", expect.stringContaining("data:image/svg+xml"));
		fireEvent.load(picture!);
		expect(view.querySelector("[data-testid=artifact-comments-media-overlay]")).not.toBeNull();
	});

	it("shows the plain picture where notes are off, as for a saved version", () => {
		render(<WithNotes notes={false} />);
		expect(screen.queryByTestId("svg-note-view")).not.toBeInTheDocument();
		expect(screen.getByRole("img", { name: "logo.svg" })).toBeInTheDocument();
	});

	it("says when the picture fails", () => {
		render(<WithNotes notes={false} />);
		fireEvent.error(screen.getByRole("img", { name: "logo.svg" }));
		expect(screen.getByText(/preview/i)).toBeInTheDocument();
	});
});
