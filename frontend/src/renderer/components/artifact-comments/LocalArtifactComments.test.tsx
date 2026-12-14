import { act, render, screen } from "@testing-library/react";
import { useRef, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { TooltipProvider } from "../ui/tooltip";
import { LocalArtifactCommentMarks } from "./LocalArtifactComments";

const KEY = artifactCommentsKey("sess-pdf", "report.pdf");

/** A view whose pages scroll inside it, as a PDF's do. */
function PdfLikeView({ children }: { children?: ReactNode }) {
	const ref = useRef<HTMLDivElement>(null);
	const queue = useArtifactCommentQueue({ name: "report.pdf", path: "report.pdf", sessionId: "sess-pdf" });
	return (
		<TooltipProvider>
			<div data-artifact-scroll="" data-testid="view" ref={ref}>
				<div data-artifact-scroll="" data-testid="pages"><p>Ship on Friday.</p></div>
				{children}
			</div>
			{/* Beside the view, as the file view has it: the view's ref is set by the time the marks place. */}
			<LocalArtifactCommentMarks containerRef={ref} queue={queue} />
		</TooltipProvider>
	);
}

describe("LocalArtifactCommentMarks", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
	});

	it("moves a note's pin with pages that scroll inside the view, and hides it once they scroll its text away", async () => {
		let textTop = 200;
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(40, textTop, 120, 16));
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			// The view and its pages' scroller both show 0 to 400.
			return this.dataset.testid ? new DOMRect(0, 0, 400, 400) : new DOMRect(0, 0, 0, 0);
		});
		act(() => {
			useArtifactCommentsStore.getState().addThread(KEY, { sessionId: "sess-pdf", path: "report.pdf", name: "report.pdf" }, { place: { kind: "selection", quote: "Ship on Friday." }, body: "Say which Friday" });
		});
		render(<PdfLikeView />);
		const pin = await screen.findByRole("button", { name: /1/ });
		expect(pin.parentElement).toHaveStyle({ top: "200px" });

		textTop = 50;
		await act(async () => {
			screen.getByTestId("pages").dispatchEvent(new Event("scroll"));
			await new Promise((resolve) => requestAnimationFrame(resolve));
		});
		expect(screen.getByRole("button", { name: /1/ }).parentElement).toHaveStyle({ top: "50px" });

		textTop = -100;
		await act(async () => {
			screen.getByTestId("pages").dispatchEvent(new Event("scroll"));
			await new Promise((resolve) => requestAnimationFrame(resolve));
		});
		expect(screen.queryByRole("button", { name: /1/ })).not.toBeInTheDocument();
	});
});
