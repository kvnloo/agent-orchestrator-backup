import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUp, Check, Loader2 } from "@/components/app-icons";
import { apiErrorException } from "../../lib/api-error-exception";
import { apiErrorMessage } from "../../lib/api-client";
import { clientForSessionHost } from "../../lib/host-clients";
import { cn } from "../../lib/utils";
import { artifactCommentsHost } from "../../stores/artifact-comments-store";
import {
	ArtifactNotesCards,
	heldArtifactNoteIds,
	releaseCarriedArtifactComments,
	settleCarriedArtifactComments,
	takeSessionArtifactComments,
	useSessionArtifactNotes,
} from "../chat/ArtifactNotesCards";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";

/** Sends one message to a session's agent. */
export type SessionMessageSender = (message: string) => Promise<void>;

/** The daemon's limit on a message sent to a session (its send API's `message`). */
export const DAEMON_SEND_MAX_BYTES = 4096;

/** The daemon's (or another host's) send to a session, as the chat's own send would reach it. */
export function daemonSessionSender(sessionId: string, hostId: string | undefined, fallbackError: string): SessionMessageSender {
	return async (message) => {
		const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/send", {
			params: { path: { sessionId } },
			body: { message, userAuthored: true },
		});
		if (error) throw apiErrorException(error, fallbackError);
	};
}

// What was typed in each session's dock, kept while the app runs: closing the
// preview or leaving full screen does not lose it.
const typedBySession = new Map<string, string>();

/**
 * A small chat box for an artifact viewed away from its session's chat (full
 * screen, the Artifacts page): the session's notes waiting to be sent, one
 * card per file as in the chat box, a line to type in, and Send. The notes
 * go with what was typed, as the session's chat would send them. Once sent,
 * Open in session leads to the conversation.
 */
export function ArtifactChatDock({ className, hostId, maxBytes, onOpenSession, send, sessionId }: {
	className?: string;
	hostId?: string;
	/** The most one message may hold, notes and text, for `send`. */
	maxBytes?: number;
	/** Opens the session's chat, after a send. */
	onOpenSession?: () => void;
	send: SessionMessageSender;
	sessionId: string;
}) {
	const { t } = useTranslation();
	const draftKey = `${artifactCommentsHost(hostId) ?? ""}\u0000${sessionId}`;
	const [text, setTextState] = useState(() => typedBySession.get(draftKey) ?? "");
	const setText = (next: string) => {
		setTextState(next);
		if (next) typedBySession.set(draftKey, next);
		else typedBySession.delete(draftKey);
	};
	const notes = useSessionArtifactNotes(sessionId, hostId);
	const [status, setStatus] = useState<"idle" | "sending" | "sent" | "error">("idle");
	const [error, setError] = useState("");
	const sending = status === "sending";
	// Notes a chat message awaiting its outcome carried wait for that message's retry.
	// Read from storage when the notes change (a message carrying some marks them), not per keystroke.
	const held = useMemo(() => heldArtifactNoteIds(sessionId, hostId), [hostId, notes, sessionId]);
	const sendable = notes.some((entry) => entry.notes.some((note) => !held.has(note.id)));
	const canSend = !sending && (sendable || Boolean(text.trim()));
	const submit = async () => {
		if (!canSend) return;
		const typed = text.trim();
		const carried = takeSessionArtifactComments(sessionId, hostId, typed, maxBytes, heldArtifactNoteIds(sessionId, hostId));
		// Typed text no note fits beside (a slash command, or long text) goes alone, as from the
		// chat, and the notes wait. Sent for notes alone, and not one fits a message from here: say so.
		if (!carried && sendable && !typed) {
			setError(t("artifactComments.local.tooLong"));
			setStatus("error");
			return;
		}
		if (!carried && !typed) return;
		setStatus("sending");
		setError("");
		// Sent text is no longer kept for the session: a dock opened again while this sends
		// starts empty rather than offering the same words again. A failure brings it back.
		const kept = text;
		if (typed) typedBySession.delete(draftKey);
		try {
			await send(carried?.text ?? typed);
			if (carried) settleCarriedArtifactComments(carried);
			setText("");
			setStatus("sent");
		} catch (sendError) {
			if (carried) releaseCarriedArtifactComments(carried);
			if (typed && !typedBySession.has(draftKey)) typedBySession.set(draftKey, kept);
			setError(apiErrorMessage(sendError, t("remote.sendFailed")));
			setStatus("error");
		}
	};
	return (
		<form
			className={cn("cursor-chat-composer flex w-full shrink-0 flex-col gap-1.5 border-t border-border bg-background px-3 py-2", className)}
			data-testid="artifact-chat-dock"
			onSubmit={(event) => {
				event.preventDefault();
				void submit();
			}}
		>
			{notes.length > 0 ? (
				<div className="board-scrollbar flex min-w-0 gap-2 overflow-x-auto pb-0.5">
					<ArtifactNotesCards entries={notes} />
				</div>
			) : null}
			<div className="flex min-w-0 items-end gap-1.5">
				<textarea
					aria-label={t("sideChat.messageTheAgent")}
					className="board-scrollbar max-h-32 min-h-8 min-w-0 flex-1 resize-none border-0 bg-transparent px-1 py-1.5 font-sans text-control leading-5 text-foreground outline-none field-sizing-content placeholder:text-muted-foreground"
					onChange={(event) => {
						setText(event.target.value);
						if (status !== "sending") setStatus("idle");
					}}
					onKeyDown={(event) => {
						if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.nativeEvent.isComposing) {
							event.preventDefault();
							void submit();
						}
					}}
					placeholder={t("sideChat.messageTheAgent")}
					// What is typed while it sends would be cleared with the sent text.
					readOnly={sending}
					rows={1}
					value={text}
				/>
				<Button aria-label={t("sideChat.sendMessage")} disabled={!canSend} shape="pill" size="icon-sm" type="submit" variant="primary">
					{sending ? <Loader2 aria-hidden="true" className="size-icon-sm animate-spin" /> : <ArrowUp aria-hidden="true" className="size-icon-sm" />}
				</Button>
			</div>
			{status === "error" ? <p className="px-1 text-xs text-error" role="alert">{error}</p> : null}
			{/* Mounted before the send, so a screen reader announces it. */}
			<div aria-live="polite" role="status">
				{status === "sent" ? (
					<p className="flex min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground">
						<Check aria-hidden="true" className="size-icon-sm shrink-0 text-success" />
						<span>{t("browser.sent")}</span>
						{onOpenSession ? (
							<>
								<span aria-hidden="true" className="text-passive">·</span>
								<Pressable className="font-medium text-foreground hover:underline" onClick={onOpenSession}>{t("artifacts.openInSession")}</Pressable>
							</>
						) : null}
					</p>
				) : null}
			</div>
		</form>
	);
}
