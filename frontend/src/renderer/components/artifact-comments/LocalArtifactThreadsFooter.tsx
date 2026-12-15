import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, ChevronUp, Loader2, RotateCcw, Send } from "@/components/app-icons";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { apiErrorMessage } from "../../lib/api-client";
import { cn } from "../../lib/utils";
import { useArtifactCommentsStore, useQueuedCommentIds, type LocalArtifactThread } from "../../stores/artifact-comments-store";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { heldArtifactNoteIds, releaseCarriedArtifactComments, settleCarriedArtifactComments, takeSessionArtifactComments } from "../chat/ArtifactNotesCards";
import { DAEMON_SEND_MAX_BYTES, daemonSessionSender, type SessionMessageSender } from "./ArtifactChatDock";
import { useCommentPlaceLabel } from "./comment-place-label";

const SENT_SHOWN_MS = 2500;

/** A thread waits in the chat box when any of its comments does. */
function threadQueued(thread: LocalArtifactThread, queued: ReadonlySet<string>): boolean {
	return thread.comments.some((comment) => queued.has(comment.id));
}

/**
 * The strip under an unpublished file with threads on it: how many there are,
 * Review (the list of threads, opening above the strip) and Send N in chat,
 * which sends every open thread on this file to the session's agent now.
 * `sendMessage` is a cloud session's send; unset, the daemon's.
 */
export function LocalArtifactThreadsFooter({ queue, sendMessage }: { queue: ArtifactCommentQueue; sendMessage?: SessionMessageSender }) {
	const { t } = useTranslation();
	const { key, threads, owner } = queue;
	const queued = useQueuedCommentIds(key);
	const placeLabel = useCommentPlaceLabel();
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === key ? state.shown.id : null));
	const [open, setOpen] = useState(false);
	const [showResolved, setShowResolved] = useState(false);
	const openThreads = useMemo(() => threads.filter((thread) => !thread.resolvedAt), [threads]);
	const resolved = useMemo(() => threads.filter((thread) => thread.resolvedAt), [threads]);
	const toAdd = openThreads.filter((thread) => !threadQueued(thread, queued));
	const [status, setStatus] = useState<"idle" | "sending" | "sent">("idle");
	const [error, setError] = useState("");
	useEffect(() => {
		if (status !== "sent") return;
		const timer = setTimeout(() => setStatus("idle"), SENT_SHOWN_MS);
		return () => clearTimeout(timer);
	}, [status]);
	if (threads.length === 0) return null;
	const sendAll = async () => {
		if (status === "sending") return;
		setError("");
		const store = useArtifactCommentsStore.getState();
		for (const thread of toAdd) store.addThreadToChat(key, thread.id);
		const { sessionId, hostId } = owner;
		const carried = takeSessionArtifactComments(sessionId, hostId, "", sendMessage ? undefined : DAEMON_SEND_MAX_BYTES, heldArtifactNoteIds(sessionId, hostId), key);
		if (!carried) {
			setError(t("artifactComments.local.tooLong"));
			return;
		}
		setStatus("sending");
		try {
			await (sendMessage ?? daemonSessionSender(sessionId, hostId, t("remote.sendFailed")))(carried.text);
			settleCarriedArtifactComments(carried);
			setStatus("sent");
		} catch (sendError) {
			releaseCarriedArtifactComments(carried);
			setError(apiErrorMessage(sendError, t("remote.sendFailed")));
			setStatus("idle");
		}
	};
	const row = (thread: LocalArtifactThread, number: number | null) => {
		const first = thread.comments[0];
		const where = thread.place.kind === "selection" ? `“${thread.place.quote}”` : placeLabel(thread.place);
		const replies = thread.comments.length - 1;
		const body = (
			<>
				<span className={cn("inline-flex size-5 shrink-0 items-center justify-center rounded-full rounded-bl-none text-caption font-medium tabular-nums", thread.id === shownId ? "bg-logo-accent text-logo-accent-foreground" : "bg-primary text-primary-foreground", number === null && "bg-interactive-active text-muted-foreground")}>
					{number ?? <Check aria-hidden="true" className="size-icon-xs" />}
				</span>
				<span className="flex min-w-0 flex-1 flex-col">
					{where ? <span className="truncate text-xs text-muted-foreground">{where}</span> : null}
					<span className="truncate text-sm text-foreground">
						{first?.body || t("artifactComments.local.wholeFile")}
						{replies > 0 ? <span className="text-muted-foreground"> · {t("artifactComments.replies", { count: replies })}</span> : null}
					</span>
				</span>
			</>
		);
		if (number === null) {
			return (
				<div className="flex min-h-9 items-center gap-2.5 rounded-md px-2 py-1 opacity-70" key={thread.id}>
					{body}
					<Tooltip>
						<TooltipTrigger asChild>
							<Button aria-label={t("artifactComments.reopen")} onClick={() => useArtifactCommentsStore.getState().setThreadResolved(key, thread.id, false)} size="icon-xs" type="button" variant="quiet">
								<RotateCcw aria-hidden="true" className="size-icon-sm" />
							</Button>
						</TooltipTrigger>
						<TooltipContent side="top">{t("artifactComments.reopen")}</TooltipContent>
					</Tooltip>
				</div>
			);
		}
		return (
			<Pressable
				aria-pressed={thread.id === shownId}
				className="flex min-h-9 w-full items-center gap-2.5 rounded-md px-2 py-1 text-left outline-none hover:bg-interactive-hover focus-visible:ring-1 focus-visible:ring-ring aria-pressed:bg-interactive-active"
				key={thread.id}
				onClick={() => setShown({ key, id: thread.id })}
				type="button"
			>
				{body}
			</Pressable>
		);
	};
	return (
		<div aria-label={t("artifactComments.local.footerLabel")} className="shrink-0 border-t border-border bg-background" data-artifact-comment-ui="" data-artifact-threads-footer="" data-testid="local-threads-footer" role="region">
			{open ? (
				<div className="flex max-h-64 flex-col border-b border-border">
					<div className="flex items-center gap-2 px-3 pt-2 pb-1">
						<span className="text-xs font-medium text-foreground">{t("artifactComments.local.openThreads")}</span>
						<span className="flex-1" />
						{resolved.length > 0 ? (
							<Button onClick={() => setShowResolved((shown) => !shown)} size="xs" type="button" variant="quiet" aria-pressed={showResolved}>
								{t("artifactComments.local.showResolved", { count: resolved.length })}
							</Button>
						) : null}
					</div>
					<div className="board-scrollbar flex min-h-0 flex-col overflow-y-auto px-1 pb-1.5">
						{openThreads.length === 0 ? <p className="px-2 py-2 text-xs text-muted-foreground">{t("artifactComments.local.noThreads")}</p> : null}
						{openThreads.map((thread, index) => row(thread, index + 1))}
						{showResolved ? resolved.map((thread) => row(thread, null)) : null}
					</div>
				</div>
			) : null}
			<div className="flex h-10 items-center gap-2 pr-2 pl-3 text-sm">
				<span className="font-medium text-foreground">{t("artifactComments.local.footerThreads", { count: openThreads.length })}</span>
				<span className="flex-1" />
				<Button aria-expanded={open} onClick={() => setOpen((value) => !value)} size="xs" type="button" variant="quiet">
					{t("artifactComments.local.review")}
					{open ? <ChevronDown aria-hidden="true" className="size-icon-sm" /> : <ChevronUp aria-hidden="true" className="size-icon-sm" />}
				</Button>
				<span aria-live="polite" role="status">
					{status === "sent" ? (
						<span className="flex items-center gap-1.5 text-xs text-muted-foreground">
							<Check aria-hidden="true" className="size-icon-sm text-success" />
							{t("browser.sent")}
						</span>
					) : null}
				</span>
				{openThreads.length > 0 && status !== "sent" ? (
					<Button disabled={status === "sending"} onClick={() => void sendAll()} size="xs" type="button" variant="secondary">
						{status === "sending" ? <Loader2 aria-hidden="true" className="size-icon-sm animate-spin" /> : <Send aria-hidden="true" className="size-icon-sm" />}
						{t("artifactComments.local.sendAllInChat", { count: openThreads.length })}
					</Button>
				) : null}
			</div>
			{error ? <p className="px-3 pb-2 text-xs text-error" role="alert">{error}</p> : null}
		</div>
	);
}
