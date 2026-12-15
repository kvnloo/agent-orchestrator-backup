import { createFileRoute, useRouterState } from "@tanstack/react-router";
import { UsageView } from "../components/usage/UsageView";

type UsageSearch = { view?: "aoCloud" };

declare module "@tanstack/history" {
	interface HistoryState {
		usageRequest?: number;
	}
}

export const Route = createFileRoute("/_shell/usage")({
	validateSearch: (search: Record<string, unknown>): UsageSearch => (search.view === "aoCloud" ? { view: "aoCloud" } : {}),
	component: UsageRoute,
});

function UsageRoute() {
	const { view } = Route.useSearch();
	const entry = useRouterState({ select: (state) => state.location.state.__TSR_key });
	return <UsageView key={view ? `${view}:${entry ?? ""}` : ""} initialView={view} />;
}
