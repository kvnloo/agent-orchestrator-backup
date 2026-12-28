import { useMutation, useQueryClient } from "@tanstack/react-query";
import { KeyRound, LoaderCircle } from "@/components/app-icons";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../../../hooks/useCloudCp";
import { cloudHarnessVersion, useCloudHarnessVersions } from "../../../hooks/useCloudHarnessVersions";
import { versionLabel } from "../../../hooks/useHarnessUpdates";
import { useCloudOffering } from "../../../hooks/useCloudOffering";
import { CLOUD_ENDPOINT_PROTOCOLS, CUSTOM_MODEL_ENDPOINTS_FEATURE, CUSTOM_MODEL_SESSIONS_FEATURE, endpointReadyHarnesses, useCloudCustomModels } from "../../../hooks/useCloudCustomModels";
import { useCloudOrg } from "../../../hooks/useCloudOrg";
import { providerConnectionsQueryKey, useProviderConnections } from "../../../hooks/useProviderConnections";
import { CloudCpError, type CloudCpProviderConnection } from "../../../lib/cloud-cp";
import { CLOUD_AGENT_PROVIDERS, cloudAgentInfos, connectedCredentialType, isCloudHarnessConnected } from "../../../lib/cloud-agents";
import { CloudHarnessLoginPanel, type CloudHarness } from "../CloudHarnessLoginPanel";
import { SettingsRow } from "../SettingsRow";
import { Button } from "../../ui/button";
import { CursorLimitsNote } from "../../usage/CursorLimits";
import { CloudAgentAccountsPanel } from "./CloudAgentAccountsPanel";
import { CloudEndpointModels, CloudEndpointSavedRow } from "./CloudHarnessEndpoint";
import { CloudHarnessModelsPanel } from "./CloudHarnessModelsPanel";
import { HarnessDetailGroup, HarnessInstallation, HarnessLoginButton, HarnessSignInRow } from "./harness-ui";
import { HarnessPages, useHarnessNavigation } from "./HarnessPages";

/** Subscription logins, as isCloudSubscriptionAccount counts them: not an API key. */
const CLOUD_SUBSCRIPTION_CREDENTIALS: ReadonlySet<string> = new Set(["oauth_token", "auth_json", "access_token", "google_oauth"]);

export function CloudHarnessContent({ focusAgentId, search, onDetailChange }: { focusAgentId?: string; search: string; onDetailChange?: (open: boolean) => void }) {
	const { t } = useTranslation();
	const { org, isLoading, error } = useCloudOrg();
	const { baseUrl, userId, loading } = useCloudCp();
	const connections = useProviderConnections();
	if (error || connections.error) return <p className="px-3 py-6 text-sm text-error" role="alert">{String(error ?? connections.error)}</p>;
	if (isLoading || (!org && loading)) return <p role="status" className="px-3 py-6 text-center text-sm text-settings-muted">{t("settings.harness.cloud.loading")}</p>;
	if (!org?.id) return <p className="px-3 py-6 text-center text-sm text-settings-muted">{t("settings.cloudAgents.signIn")}</p>;
	return <>
		<CloudHarnessPages key={JSON.stringify([baseUrl, userId, org.id])} connections={connections.data} pending={connections.isPending} focusAgentId={focusAgentId} onDetailChange={onDetailChange} orgId={org.id} search={search} />
		{hasSavedGitHubToken(connections.data) ? <div className="mt-3 shrink-0 border-t border-border px-3 pt-3"><SavedGitHubTokenRow /></div> : null}
	</>;
}

function CloudHarnessPages({ connections, pending, focusAgentId, onDetailChange, orgId, search }: {
	connections: CloudCpProviderConnection[] | undefined;
	pending: boolean;
	focusAgentId?: string;
	onDetailChange?: (open: boolean) => void;
	orgId: string;
	search: string;
}) {
	const { t } = useTranslation();
	const versions = useCloudHarnessVersions();
	// Each harness can hold several accounts: its Account tab lists them instead of one login.
	// A custom base URL, as on the local side, for the harnesses that take one, when
	// the organization's offering lists custom-model-endpoints; never probed otherwise.
	const { agentAccounts, features } = useCloudOffering();
	const takesEndpoint = (agentId: CloudHarness) => features.includes(CUSTOM_MODEL_ENDPOINTS_FEATURE) && Boolean(CLOUD_ENDPOINT_PROTOCOLS[agentId]);
	// With custom model sessions, a harness whose own endpoint can run a session
	// is ready without a login, as the New Task picker counts it: it is shown
	// ready on its endpoint rather than not connected.
	const endpointSessions = features.includes(CUSTOM_MODEL_SESSIONS_FEATURE);
	const customModels = useCloudCustomModels(orgId, endpointSessions);
	const endpointHarnesses = useMemo(() => endpointReadyHarnesses(endpointSessions ? customModels.data?.connections : undefined),
		[endpointSessions, customModels.data?.connections]);
	const [loginAgent, setLoginAgent] = useState<CloudHarness | null>(null);
	// The login opens on the custom base URL when its row's Edit asked for it.
	const [editEndpoint, setEditEndpoint] = useState(false);
	const [pendingLoginAgent, setPendingLoginAgent] = useState<CloudHarness | null>(null);
	const readiness = new Map(cloudAgentInfos(connections, endpointHarnesses).map((agent) => [agent.id, agent]));
	const closeLogin = () => { setEditEndpoint(false); setLoginAgent(null); };
	const navigation = useHarnessNavigation({
		agents: CLOUD_AGENT_PROVIDERS, readiness, search, focusReady: !pending,
		target: CLOUD_AGENT_PROVIDERS.find((id) => id === focusAgentId),
		pinned: [loginAgent, pendingLoginAgent],
		onSelect: (id) => { if (id !== loginAgent) closeLogin(); },
		onLeaveAccount: closeLogin,
		onDetailChange,
	});
	const { selected } = navigation;
	const selectedConnected = selected ? isCloudHarnessConnected(connections, selected) : false;
	const selectedOnEndpoint = selected ? !selectedConnected && endpointHarnesses.has(selected) : false;
	const selectedVersion = selected ? cloudHarnessVersion(versions.data, selected) : undefined;
	// How the harness is logged in, worded as the local Account card says it.
	const loginDescription = (agentId: CloudHarness) => {
		const credentialType = connectedCredentialType(connections, agentId);
		if (CLOUD_SUBSCRIPTION_CREDENTIALS.has(credentialType)) return t("settings.harness.signedInWithAccount");
		if (credentialType === "api_key" || credentialType.endsWith("_api_key")) return t("settings.harness.usingApiKey");
		return undefined;
	};
	const reportPending = (agentId: CloudHarness, pending: boolean) => setPendingLoginAgent((current) => pending ? agentId : current === agentId ? null : current);
	const accountTab = (agentId: CloudHarness) => <div className="flex flex-col gap-6">
		<HarnessInstallation
			label={versions.data && !selectedVersion ? t("settings.harness.cloud.included") : undefined}
			version={selectedVersion ? versionLabel(selectedVersion) : undefined}
			fallback={versions.isPending ? t("settings.harness.cloud.loading") : !versions.data ? t("settings.harness.versionUnavailable") : undefined}
		/>
		{/* With accounts the list logs in: it opens on adding one while there is none. */}
		{agentAccounts ? <CloudAgentAccountsPanel key={agentId} agent={agentId} addFirst endpoint={takesEndpoint(agentId)}
			onLoginPendingChange={(pending) => reportPending(agentId, pending)} />
			// As on the local Account card, the login takes the status row's place while it is open.
			: <HarnessDetailGroup title={t("settings.harness.account")}>
				{loginAgent === agentId ? null : takesEndpoint(agentId) ? <CloudEndpointSavedRow agentId={agentId} orgId={orgId} disabled={false} onEdit={() => { setEditEndpoint(true); setLoginAgent(agentId); }} /> : null}
				{loginAgent === agentId ? <CloudHarnessLoginPanel key={agentId} agent={agentId} endpoint={takesEndpoint(agentId) ? { initiallyOpen: editEndpoint } : undefined} onClose={closeLogin} onPendingChange={(pending) => reportPending(agentId, pending)} /> : <HarnessSignInRow
					connected={selectedConnected || selectedOnEndpoint}
					label={t(selectedConnected ? "settings.harness.loggedIn" : selectedOnEndpoint ? "settings.harness.cloudEndpointReady" : "settings.harness.cloudNotConnected")}
					description={selectedConnected ? loginDescription(agentId) : undefined}
				>
					<HarnessLoginButton primary secondary={selectedConnected || selectedOnEndpoint} onClick={() => setLoginAgent(agentId)}>
						{selectedConnected ? t("settings.harness.loginAgain") : t("settings.harness.login")}
					</HarnessLoginButton>
				</HarnessSignInRow>}
			</HarnessDetailGroup>}
		{agentId === "cursor" && selectedConnected ? <CursorLimitsNote className="-mt-3" /> : null}
	</div>;

	const cloudModels = selected && <CloudHarnessModelsPanel agentId={selected} orgId={orgId} connected={selectedConnected} multiAccount={Boolean(agentAccounts)} onOpenAccount={() => navigation.changeTab("account")} />;
	return <HarnessPages
		navigation={navigation}
		statusPrefix="cloud-"
		loading={pending ? <p role="status" className="w-full px-3 py-6 text-center text-sm text-settings-muted">{t("settings.harness.cloud.loading")}</p> : null}
		row={(id) => {
			const loggedIn = isCloudHarnessConnected(connections, id);
			return {
				status: t(loggedIn ? "settings.harness.loggedIn" : endpointHarnesses.has(id) ? "settings.harness.cloudEndpointReady" : "settings.harness.cloudNotConnected"),
				muted: readiness.get(id)?.effectiveReadiness !== "ready",
				indicator: pendingLoginAgent === id ? <LoaderCircle className="size-icon-md shrink-0 animate-spin text-settings-muted" aria-label={t("settings.harness.loginInProgress")} role="status" /> : null,
			};
		}}
		panels={selected && {
			account: accountTab(selected),
			models: takesEndpoint(selected) ? <CloudEndpointModels agentId={selected} orgId={orgId} fallback={cloudModels} /> : cloudModels,
		}}
	/>;
}

/** A GitHub token saved for Cloud before it reached GitHub through the GitHub App, whatever its last check said. */
function hasSavedGitHubToken(connections: CloudCpProviderConnection[] | undefined): boolean {
	return (connections ?? []).some((connection) => connection.provider === "github" && connection.label === "default");
}

/** The control plane has no saved GitHub token for this person (DELETE /me/github-pat answered 404 not_found). */
function isTokenAlreadyGone(error: unknown): boolean {
	return error instanceof CloudCpError && error.status === 404 && error.code === "not_found";
}

/**
 * Nothing saves a GitHub token for Cloud any more, but the control plane keeps
 * one saved earlier and can still use it, so its owner can remove it here. The
 * row leaves once the token is gone.
 */
function SavedGitHubTokenRow() {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const queryClient = useQueryClient();
	const remove = useMutation({
		mutationFn: async () => {
			try {
				await client.deleteGitHubPAT();
			} catch (error) {
				// Already gone (removed from another device) is what Remove asked for.
				if (!isTokenAlreadyGone(error)) throw error;
			}
		},
		// Refetch either way, so the row matches what the control plane holds.
		onSettled: () => queryClient.invalidateQueries({ queryKey: providerConnectionsQueryKey }),
	});
	return <SettingsRow
		data-saved-github-token=""
		description={remove.isError
			? <span className="text-error" role="alert">{t("settings.cloudAgents.savedGitHubToken.errorRemove")}</span>
			: t("settings.cloudAgents.savedGitHubToken.hint")}
		icon={KeyRound}
		label={t("settings.cloudAgents.savedGitHubToken.title")}
	>
		<Button loading={remove.isPending} loadingLabel={t("settings.cloudAgents.savedGitHubToken.removing")} onClick={() => remove.mutate()} type="button" variant="destructive-ghost">
			{t("settings.cloudAgents.savedGitHubToken.remove")}
		</Button>
	</SettingsRow>;
}
