import type { ReactNode } from "react";
import { useOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { ProjectBotsRail, ProjectBotsSection } from "../projectbots/ProjectBotsSidebar";

/** What the sidebar's own section header takes, so this section's header matches the others. */
export type BotsSectionHeaderProps = {
	label: string;
	open: boolean;
	onToggle: () => void;
	trailing: ReactNode;
};

/** The sidebar's Bots section: every project as its bot, in Orchestrator V2 only. */
export function BotsSidebarSection({ renderHeader }: { renderHeader: (props: BotsSectionHeaderProps) => ReactNode }) {
	const mode = useOrchestratorMode();
	if (mode !== "v2") return null;
	return <ProjectBotsSection renderHeader={renderHeader} />;
}

/** The bots as faces for the collapsed rail, in Orchestrator V2 only. */
export function BotsSidebarRail({ renderBot }: { renderBot: (props: { bot: { id: string; name: string; color: string }; active: boolean; open: () => void }) => ReactNode }) {
	const mode = useOrchestratorMode();
	if (mode !== "v2") return null;
	return <ProjectBotsRail renderBot={renderBot} />;
}
