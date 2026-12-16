import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { AgentAccount } from "../../hooks/useAgentAccounts";
import { TooltipProvider } from "../ui/tooltip";
import { UsageLimits } from "./UsageLimits";

describe("UsageLimits", () => {
	it("renders AGY quota windows alongside Codex and Claude Code", () => {
		const now = new Date("2026-11-30T12:00:00Z");
		const accounts: AgentAccount[] = [
			{
				id: "device-agy",
				provider: "agy",
				device: true,
				email: "agy-user@example.com",
				plan: "Google AI Ultra",
				kind: "subscription",
				default: false,
				signedIn: true,
				loggedIn: true,
				limits: {
					fetchedAt: "2026-11-30T11:59:00Z",
					windows: [
						{ id: "gemini-5h", label: "Gemini · Session (5h)", usedPercent: 12, durationMinutes: 300, resetsAt: "2026-11-30T15:15:00Z" },
						{ id: "gemini-weekly", label: "Gemini · Weekly", usedPercent: 3, durationMinutes: 10080, resetsAt: "2026-12-07T10:44:31Z" },
						{ id: "3p-5h", label: "Claude and GPT · Session (5h)", usedPercent: 0, durationMinutes: 300 },
					],
				},
			},
		];
		render(<TooltipProvider><UsageLimits accounts={accounts} now={now} /></TooltipProvider>);
		expect(screen.getByRole("heading", { name: "AGY" })).toBeInTheDocument();
		expect(screen.getByText("agy-user@example.com")).toBeInTheDocument();
		expect(screen.getByText("This computer's login · Google AI Ultra plan")).toBeInTheDocument();
		expect(screen.getByText("Gemini · Session (5h)")).toBeInTheDocument();
		expect(screen.getByText("Gemini · Weekly")).toBeInTheDocument();
		expect(screen.getByText("Claude and GPT · Session (5h)")).toBeInTheDocument();
		expect(screen.getByRole("progressbar", { name: "Gemini · Session (5h): 12% used" })).toHaveAttribute("aria-valuenow", "12");
	});

	it("explains non-subscription API-key logins without marking them signed out", () => {
		const now = new Date("2026-11-30T12:00:00Z");
		const accounts: AgentAccount[] = [
			{
				id: "device-agy",
				provider: "agy",
				device: true,
				kind: "subscription",
				default: false,
				signedIn: false,
				loggedIn: true,
			},
		];
		render(<TooltipProvider><UsageLimits accounts={accounts} now={now} /></TooltipProvider>);
		expect(screen.getByText("Logged in without a subscription")).toBeInTheDocument();
		expect(screen.queryByText("Signed out")).not.toBeInTheDocument();
	});

	it("leads each account with its tightest window and lists every window in an aligned table", () => {
		const now = new Date("2026-11-30T12:00:00Z");
		const accounts: AgentAccount[] = [
			{
				id: "claude-a",
				provider: "claude",
				device: false,
				email: "a@example.com",
				kind: "subscription",
				default: true,
				signedIn: true,
				loggedIn: true,
				limits: {
					fetchedAt: "2026-11-30T11:59:00Z",
					windows: [
						{ id: "5h", label: "5-hour", usedPercent: 20, durationMinutes: 300, resetsAt: "2026-11-30T15:00:00Z" },
						{ id: "weekly", label: "Weekly", usedPercent: 85, durationMinutes: 10080, resetsAt: "2026-12-04T12:00:00Z" },
					],
				},
			},
		];
		render(<TooltipProvider><UsageLimits accounts={accounts} now={now} /></TooltipProvider>);
		const headroom = document.querySelector("[data-usage-headroom]");
		expect(headroom).toHaveTextContent("15% left");
		expect(headroom).toHaveTextContent("Tightest: Weekly");
		expect(screen.getByRole("table")).toBeInTheDocument();
		expect(screen.getAllByRole("row")).toHaveLength(3);
		expect(screen.getByRole("columnheader", { name: "Left" })).toBeInTheDocument();
		expect(screen.getByRole("progressbar", { name: "Weekly: 85% used" })).toHaveAttribute("aria-valuenow", "85");
	});

	it("shows the empty state without accounts", () => {
		render(<TooltipProvider><UsageLimits accounts={[]} now={new Date()} /></TooltipProvider>);
		expect(screen.getByText("No accounts report limits yet")).toBeInTheDocument();
	});
});
