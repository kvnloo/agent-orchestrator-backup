import { TriangleAlert } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { agentAccountLabel, agentAccountProviderHarness, agentAccountProviderNames, describeAccountProblem, type AgentAccount, type AgentAccountLimitWindow } from "../../hooks/useAgentAccounts";
import { agentTone } from "../../lib/agent-tone";
import { formatCountdown, groupAccounts, headroomPercent, limitWindowPace, tightestWindow, usedPercent } from "../../lib/usage-limits";
import { formatRelativeTime } from "../../lib/usage-format";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { AgentAvatar } from "../AgentAvatar";
import { formatPlanName } from "../settings/AgentAccountsSection";
import { Button } from "../ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { Pressable } from "../ui/pressable";

export function usedTone(used: number): string | null {
	return used >= 100 ? "bg-error" : used >= 75 ? "bg-warning" : null;
}

/**
 * The window table's columns, in order. Reorder, drop or resize one here and the
 * header follows; each row's cells in LimitWindowRow must match.
 */
const LIMIT_COLUMNS = [
	{ key: "window", label: "usage.limits.column.window", className: "w-[30%]" },
	{ key: "left", label: "usage.limits.column.left", className: "w-20 text-end" },
	{ key: "usage", label: "usage.limits.column.usage", className: "" },
	{ key: "resets", label: "usage.limits.column.resets", className: "w-48 text-end" },
] as const;

export function UsageLimits({ accounts, now }: { accounts: readonly AgentAccount[]; now: Date }) {
	const { t, i18n } = useTranslation();
	const providers = useMemo(() => groupAccounts(accounts), [accounts]);
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);

	if (providers.length === 0) {
		return (
			<div className="flex flex-col items-center gap-2 py-16 text-center">
				<p className="text-control font-medium text-foreground">{t("usage.limits.empty")}</p>
				<p className="max-w-sm text-xs text-muted-foreground">{t("usage.limits.emptyBody")}</p>
				<Button variant="ghost" size="sm" onClick={() => openGlobalSettings("harness")}>{t("usage.limits.openSettings")}</Button>
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-10">
			{providers.map((entry) => (
				<section key={entry.provider} aria-labelledby={`usage-limits-${entry.provider}`} className="flex flex-col gap-4">
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
						<h2 id={`usage-limits-${entry.provider}`} className="inline-flex items-center gap-2 text-control font-medium text-foreground">
							<AgentAvatar provider={agentAccountProviderHarness[entry.provider]} decorative className="size-4" />
							{agentAccountProviderNames[entry.provider]}
						</h2>
						<span className="text-xs text-muted-foreground">{t("usage.limits.accounts", { count: entry.accounts.length })}</span>
						{entry.checkedAt ? (
							<span className="ms-auto text-xs text-muted-foreground">{t("usage.limits.checked", { value: formatRelativeTime(entry.checkedAt, now, i18n.language) })}</span>
						) : null}
					</div>
					<div className="flex flex-col gap-6">
						{entry.accounts.map((account) => (
							<AccountLimits key={account.id} account={account} peers={entry.accounts} harness={agentAccountProviderHarness[entry.provider]} now={now} />
						))}
					</div>
				</section>
			))}
		</div>
	);
}

function AccountLimits({ account, peers, harness, now }: { account: AgentAccount; peers: readonly AgentAccount[]; harness: string; now: Date }) {
	const { t, i18n } = useTranslation();
	const windows = account.limits?.windows ?? [];
	const plan = formatPlanName(account.plan);
	const resetCredits = account.limits?.resetCredits ?? 0;
	const meta = [
		account.device ? t("usage.limits.thisComputer") : null,
		plan ? t("settings.codexAccounts.planLabel", { name: plan }) : null,
		account.default ? t("settings.agentAccounts.default") : null,
		resetCredits > 0 ? t("usage.limits.resetCredits", { value: resetCredits }) : null,
	].filter(Boolean).join(" · ");
	const problem = describeAccountProblem(account, t);
	const issue = problem?.text ?? (account.signedIn ? null : account.loggedIn ? t("settings.agentAccounts.noSubscription") : t("usage.limits.signedOut"));
	// A check that failed on its own clears by itself, and an API-key login has no limits to fix.
	const needsUser = problem ? problem.actionable : Boolean(issue) && !account.loggedIn;
	const fetchedAt = account.limits?.fetchedAt;
	const staleFrom = issue && windows.length > 0 && fetchedAt ? t("usage.limits.staleFrom", { value: formatRelativeTime(fetchedAt, now, i18n.language) }) : null;
	const tightest = tightestWindow(windows);
	return (
		<div className="flex flex-col gap-2" data-usage-account={account.id}>
			<div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
				<div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
					<span className="truncate text-control font-medium text-foreground">{agentAccountLabel(account, peers, t)}</span>
					{meta ? <span className="text-xs text-muted-foreground">{meta}</span> : null}
					{issue ? (
						<span className="inline-flex items-center gap-1 text-xs text-muted-foreground" data-account-problem={problem ? account.problemKind ?? "unavailable" : undefined}>
							{needsUser ? <TriangleAlert aria-hidden="true" className="size-icon-sm self-center text-warning" /> : null}
							{staleFrom ? `${issue} · ${staleFrom}` : issue}
							{problem?.detail ? <Tooltip><TooltipTrigger asChild><Pressable type="button" className="text-center underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:text-foreground">{t("settings.agentAccounts.problemDetails")}</Pressable></TooltipTrigger><TooltipContent className="max-w-sm break-words font-mono">{problem.detail}</TooltipContent></Tooltip> : null}
						</span>
					) : null}
				</div>
				{tightest ? <Headroom window={tightest} /> : null}
			</div>
			{windows.length > 0 ? (
				<Table className="table-fixed">
					<TableHeader>
						<TableRow className="hover:bg-transparent">
							{LIMIT_COLUMNS.map((column) => (
								<TableHead key={column.key} className={cn("text-xs text-muted-foreground", column.className)}>{t(column.label)}</TableHead>
							))}
						</TableRow>
					</TableHeader>
					<TableBody>
						{windows.map((window) => <LimitWindowRow key={window.id} window={window} fetchedAt={account.limits?.fetchedAt} harness={harness} now={now} />)}
					</TableBody>
				</Table>
			) : !issue ? <p className="text-xs text-muted-foreground">{t("usage.limits.noWindows")}</p> : null}
		</div>
	);
}

/** An account's headline: how much room its tightest window has left. */
function Headroom({ window }: { window: AgentAccountLimitWindow }) {
	const { t, i18n } = useTranslation();
	const left = Math.round(headroomPercent(window.usedPercent));
	const tone = usedTone(100 - left);
	return (
		<span className="inline-flex items-baseline gap-1.5 whitespace-nowrap" data-usage-headroom>
			<span className={cn("text-heading-sm tabular-nums", tone === "bg-error" ? "text-error" : tone ? "text-warning" : "text-foreground")}>
				{t("usage.limits.left", { value: formatPercent(left, i18n.language) })}
			</span>
			<span className="max-w-48 truncate text-xs text-muted-foreground">{t("usage.limits.tightest", { window: window.label })}</span>
		</span>
	);
}

function formatPercent(value: number, locale: string): string {
	return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(value / 100);
}

function LimitWindowRow({ window, fetchedAt, harness, now }: { window: AgentAccountLimitWindow; fetchedAt?: string; harness: string; now: Date }) {
	const { t, i18n } = useTranslation();
	const used = Math.round(usedPercent(window.usedPercent));
	const tone = usedTone(used);
	const pace = fetchedAt ? limitWindowPace(window, fetchedAt) : null;
	const usedAtReset = pace ? Math.min(100, pace.atReset) : null;
	const countdown = formatCountdown(window.resetsAt, now);
	const runsOutIn = pace?.runsOutAt ? formatCountdown(pace.runsOutAt.toISOString(), now) : null;
	const usedLabel = formatPercent(used, i18n.language);
	return (
		<TableRow>
			<TableCell className="truncate text-control text-foreground" title={window.label}>{window.label}</TableCell>
			<TableCell className="text-end text-control tabular-nums text-foreground">{formatPercent(100 - used, i18n.language)}</TableCell>
			<TableCell>
				<div
					role="progressbar"
					aria-label={t("usage.limits.barLabel", { window: window.label, value: usedLabel })}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={used}
					className="relative h-2 min-w-0 overflow-hidden rounded-full bg-muted"
				>
					<div className={cn("h-full rounded-full", tone)} style={{ width: `${used}%`, backgroundColor: tone ? undefined : agentTone(harness) }} />
					{usedAtReset !== null && usedAtReset > used ? (
						// Clamped by the marker's own width so a projection that hits 100% stays inside the clipped track.
						<div aria-hidden="true" className="absolute inset-y-0 w-0.5 bg-foreground/70" style={{ insetInlineStart: `min(${usedAtReset}%, calc(100% - 0.125rem))` }} />
					) : null}
				</div>
			</TableCell>
			<TableCell className="text-xs tabular-nums text-muted-foreground">
				<div className="whitespace-nowrap text-end">{countdown ? t("usage.limits.resetsIn", { value: countdown }) : ""}</div>
				{pace ? (
					<div className={cn("flex items-center justify-end gap-1", pace.runsOutAt && "text-warning")}>
						{pace.runsOutAt ? <TriangleAlert aria-hidden="true" className="size-icon-sm" /> : null}
						{pace.runsOutAt
							? runsOutIn ? t("usage.limits.paceRunsOut", { value: runsOutIn }) : t("usage.limits.paceRanOut")
							: t("usage.limits.paceUsed", { value: formatPercent(usedAtReset ?? 0, i18n.language) })}
					</div>
				) : null}
			</TableCell>
		</TableRow>
	);
}
