import { act, render, screen } from "@testing-library/react";
import { useRef, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { TooltipProvider } from "../ui/tooltip";
import { LocalArtifactCommentMarks, revealRange } from "./LocalArtifactComments";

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

describe("revealRange", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		document.body.replaceChildren();
	});

	/** A 400 px tall scroller showing 0 to 400, holding text at `textTop`. */
	function scrollerWith(textTop: number) {
		const scroller = document.createElement("div");
		scroller.style.overflowY = "auto";
		const text = document.createElement("p");
		text.textContent = "Ship on Friday.";
		scroller.append(text);
		document.body.append(scroller);
		vi.spyOn(scroller, "scrollHeight", "get").mockReturnValue(2000);
		vi.spyOn(scroller, "clientHeight", "get").mockReturnValue(400);
		vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 400));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, textTop, 120, 20));
		scroller.scrollTop = 500;
		const range = document.createRange();
		range.selectNodeContents(text.firstChild!);
		return { range, scroller };
	}

	it("scrolls text above or below the view to its middle", () => {
		const above = scrollerWith(-300);
		revealRange(above.range);
		// 300 up to the view's top, then 190 more to put 20 px of text in the middle of 400.
		expect(above.scroller.scrollTop).toBe(500 - 300 - 190);
		document.body.replaceChildren();
		vi.restoreAllMocks();

		const below = scrollerWith(900);
		revealRange(below.range);
		expect(below.scroller.scrollTop).toBe(500 + 900 - 190);
	});

	it("leaves text already in view where it is", () => {
		const { range, scroller } = scrollerWith(100);
		revealRange(range);
		expect(scroller.scrollTop).toBe(500);
	});
});
