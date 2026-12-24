import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { sessionScmSummaryQueryKey, type SessionPRSummary } from "../hooks/useSessionScmSummary";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { sessionUiKey } from "./hosts";
import { useNavigateToSession } from "./navigate-to-session";
import { sessionPRLookup } from "./pr-display";
import { openPR } from "./pr-tabs";

// A worker in a bot’s panel opens there. Other local sessions open in their own sidebar.
export function usePullRequestLinkOpen(session: WorkspaceSession, hostId?: string, panelSessions?: readonly WorkspaceSession[]): ((url: string) => boolean) | undefined {
	const queryClient = useQueryClient();
	const navigateToSession = useNavigateToSession();
	const open = useCallback((url: string) => {
		const summary = queryClient.getQueryData<{ prs?: SessionPRSummary[] }>(sessionScmSummaryQueryKey(session.id, hostId));
		const local = sessionPRLookup(session, panelSessions, summary?.prs).findPR(url);
		if (local) {
			openPR(sessionUiKey(session.id, hostId), local.pr.url);
			return true;
		}
		const workspaces = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId)) ?? [];
		const match = sessionPRLookup(session, workspaces.flatMap((workspace) => workspace.sessions)).findPR(url);
		if (!match) return false;
		openPR(sessionUiKey(match.session.id, hostId), match.pr.url);
		navigateToSession(match.session.workspaceId, match.session.id, hostId);
		return true;
	}, [hostId, navigateToSession, panelSessions, queryClient, session]);
	return session.cloud ? undefined : open;
}
