import { heldArtifactNoteIds, releaseCarriedArtifactComments, settleCarriedArtifactComments, takeSessionArtifactComments } from "../chat/ArtifactNotesCards";
import { useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { DAEMON_SEND_MAX_BYTES, daemonSessionSender, type SessionMessageSender } from "./ArtifactChatDock";

/**
 * Sends `ids`, a file's notes waiting in the chat box, to its session's agent
 * now: as many messages as they need, in order. `send` is a cloud session's;
 * unset, the daemon's. Says how many went and how many are left, waiting in
 * the chat box: one too long for a message. `held` are those an earlier chat
 * message already carries, on its way or waiting for its retry: not sent again.
 * A failed send puts that message's notes back in the chat box and throws;
 * those sent before it stay sent.
 */
export async function sendFileNotes(key: string, owner: { sessionId: string; hostId?: string }, send: SessionMessageSender | undefined, fallbackError: string, ids: ReadonlySet<string>): Promise<{ sent: number; left: number; held: number }> {
	const { sessionId, hostId } = owner;
	const { sending } = useArtifactCommentsStore.getState();
	const earlier = heldArtifactNoteIds(sessionId, hostId);
	const held = [...ids].filter((id) => earlier.has(id) || sending.includes(id)).length;
	const left = new Set([...ids].filter((id) => !earlier.has(id) && !sending.includes(id)));
	let sent = 0;
	for (;;) {
		const carried = takeSessionArtifactComments(sessionId, hostId, "", send ? undefined : DAEMON_SEND_MAX_BYTES, heldArtifactNoteIds(sessionId, hostId), key, left);
		if (!carried) break;
		try {
			await (send ?? daemonSessionSender(sessionId, hostId, fallbackError))(carried.text);
		} catch (error) {
			releaseCarriedArtifactComments(carried);
			throw error;
		}
		settleCarriedArtifactComments(carried);
		for (const id of carried.ids) left.delete(id);
		sent += carried.ids.length;
	}
	const waiting = new Set((useArtifactCommentsStore.getState().pending[key]?.comments ?? []).map((note) => note.id));
	return { sent, left: [...left].filter((id) => waiting.has(id)).length, held };
}
