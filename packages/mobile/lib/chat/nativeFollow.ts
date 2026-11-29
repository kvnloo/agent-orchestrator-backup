import type { ChatScrollModule } from "../../modules/chat-scroll";

/**
 * Whether native code moves the list for the timeline (modules/chat-scroll):
 * holding what it shows still through layout changes and following output,
 * gliding unless Reduce Motion is on. On while the timeline follows the newest
 * message and no drag owns the list.
 * Each change crosses to native once; a new list (the timeline mounted it
 * again) takes over from the old.
 */
export function createNativeFollow(native: ChatScrollModule | null, viewTag: () => number | null | undefined) {
	let applied: { tag: number; following: boolean; glides: boolean } | undefined;
	const send = (tag: number, following: boolean, glides: boolean) => { void native?.setFollowing(tag, following, glides).catch(() => {}); };
	return {
		sync(following: boolean, glides = true) {
			if (!native) return;
			const tag = viewTag();
			if (tag == null) return;
			if (applied?.tag === tag && applied.following === following && applied.glides === glides) return;
			if (applied && applied.tag !== tag && applied.following) send(applied.tag, false, applied.glides);
			applied = { tag, following, glides };
			send(tag, following, glides);
		},
		release() {
			if (applied?.following) send(applied.tag, false, applied.glides);
			applied = undefined;
		},
		/** Whether native code is following for the list now (JS then leaves output to it). */
		following() {
			return Boolean(native && applied?.following);
		},
	};
}

/** A ref whose writes call `onChange`, so every place that sets it keeps the native follow in step. */
export function watchedRef<T>(initial: T, onChange: () => void): { current: T } {
	let value = initial;
	return {
		get current() { return value; },
		set current(next: T) {
			if (Object.is(next, value)) return;
			value = next;
			onChange();
		},
	};
}
