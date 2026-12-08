import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { ProjectBotView } from "../components/projectbots/ProjectBotView";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { useSettings } from "../hooks/useSettings";

type BotSearch = { panel?: boolean; host?: string };

export const Route = createFileRoute("/_shell/bots/$botId")({
	// ?panel=true opens the bot with its right panel; ?host= names the
	// self-hosted host of a remote project's bot.
	validateSearch: (search: Record<string, unknown>): BotSearch => ({
		...(search.panel === true || search.panel === "true" ? { panel: true } : {}),
		...(typeof search.host === "string" && search.host ? { host: search.host } : {}),
	}),
	component: BotRoute,
});

/** A bot is a project in Orchestrator V2: botId is the project's id. In V1 the link opens the project. */
function BotRoute() {
	const { botId } = Route.useParams();
	const { panel, host } = Route.useSearch();
	const navigate = useNavigate({ from: Route.fullPath });
	const mode = useOrchestratorMode();
	const { settings } = useSettings();
	const loaded = Boolean(settings);
	useEffect(() => {
		if (!loaded || mode === "v2") return;
		void (host
			? navigate({ to: "/host/$hostId/project/$projectId", params: { hostId: host, projectId: botId }, replace: true })
			: navigate({ to: "/projects/$projectId", params: { projectId: botId }, replace: true }));
	}, [botId, host, loaded, mode, navigate]);
	if (mode !== "v2") return null;
	return (
		<ProjectBotView
			projectId={botId}
			hostId={host}
			panelOpen={Boolean(panel)}
			onPanelOpenChange={(open) => void navigate({ search: { ...(open ? { panel: true } : {}), ...(host ? { host } : {}) }, replace: true })}
		/>
	);
}
