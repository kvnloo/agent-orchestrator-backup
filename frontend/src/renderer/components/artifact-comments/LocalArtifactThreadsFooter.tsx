import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, ChevronUp, RotateCcw } from "@/components/app-icons";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { cn } from "../../lib/utils";
import { useArtifactCommentsStore, useCommentChatStates, type LocalArtifactThread } from "../../stores/artifact-comments-store";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { useCommentPlaceLabel } from "./comment-place-label";

/** A thread is in chat when any of its comments waits in the chat box or went with a message. */
function threadInChat(thread: LocalArtifactThread, states: ReadonlyMap<string, unknown>): boolean {
	return thread.comments.some((comment) => states.has(comment.id));
}

/**
 * The strip under an unpublished file with threads on it: how many there are
 * and how many are in chat, Review (the list of threads, opening above the
 * strip) and Add N to chat, which puts every open thread not in chat yet in
 * the session's chat box. Nothing is sent from here: the threads go with the
 * next chat message.
 */
export function LocalArtifactThreadsFooter({ queue }: { queue: ArtifactCommentQueue }) {
	const { t } = useTranslation();
	const { key, threads } = queue;
	const states = useCommentChatStates(key);
	const placeLabel = useCommentPlaceLabel();
	const setShown = useArtifactCommentsStore((state) => state.setShown);
	const shownId = useArtifactCommentsStore((state) => (state.shown?.key === key ? state.shown.id : null));
	const [open, setOpen] = useState(false);
	const [showResolved, setShowResolved] = useState(false);
	const openThreads = useMemo(() => threads.filter((thread) => !thread.resolvedAt), [threads]);
	const resolved = useMemo(() => threads.filter((thread) => thread.resolvedAt), [threads]);
	const inChat = openThreads.filter((thread) => threadInChat(thread, states)).length;
	const toAdd = openThreads.filter((thread) => !threadInChat(thread, states));
	if (threads.length === 0) return null;
	const addAll = () => {
		const store = useArtifactCommentsStore.getState();
		for (const thread of toAdd) store.addThreadToChat(key, thread.id);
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
				{threadInChat(thread, states) ? <span className="shrink-0 rounded-sm bg-interactive-active px-1.5 text-caption text-muted-foreground">{t("artifactComments.inChat")}</span> : null}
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
		<div aria-label={t("artifactComments.local.footerLabel")} className="shrink-0 border-t border-border bg-background" data-artifact-comment-ui="" data-testid="local-threads-footer" role="region">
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
				{inChat > 0 ? <span className="text-muted-foreground">· {t("artifactComments.local.footerInChat", { count: inChat })}</span> : null}
				<span className="flex-1" />
				<Button aria-expanded={open} onClick={() => setOpen((value) => !value)} size="xs" type="button" variant="quiet">
					{t("artifactComments.local.review")}
					{open ? <ChevronDown aria-hidden="true" className="size-icon-sm" /> : <ChevronUp aria-hidden="true" className="size-icon-sm" />}
				</Button>
				{/* Nothing left to add once every open thread is in the chat box. */}
				{toAdd.length > 0 ? (
					<Button onClick={addAll} size="xs" type="button" variant="secondary">
						{t("artifactComments.local.addAllToChat", { count: toAdd.length })}
					</Button>
				) : null}
			</div>
		</div>
	);
}
