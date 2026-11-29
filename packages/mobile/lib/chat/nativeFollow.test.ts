import { describe, expect, it, vi } from "vitest";
import { createNativeFollow, watchedRef } from "./nativeFollow";

function nativeFollow() {
	const calls: Array<[number, boolean]> = [];
	const glides: boolean[] = [];
	return { calls, glides, module: { setFollowing: vi.fn(async (tag: number, following: boolean, glide: boolean) => { calls.push([tag, following]); glides.push(glide); }) } };
}

describe("createNativeFollow", () => {
	it("follows for the list and stops, crossing to native once per change", () => {
		const native = nativeFollow();
		const follow = createNativeFollow(native.module, () => 7);
		follow.sync(true);
		follow.sync(true);
		follow.sync(false);
		follow.sync(false);
		follow.sync(true);
		expect(native.calls).toEqual([[7, true], [7, false], [7, true]]);
	});

	it("waits for the native list to exist", () => {
		const native = nativeFollow();
		let tag: number | null = null;
		const follow = createNativeFollow(native.module, () => tag);
		follow.sync(true);
		expect(native.calls).toEqual([]);
		tag = 3;
		follow.sync(true);
		expect(native.calls).toEqual([[3, true]]);
	});

	it("moves the follow to a list the timeline mounted again", () => {
		const native = nativeFollow();
		let tag = 3;
		const follow = createNativeFollow(native.module, () => tag);
		follow.sync(true);
		tag = 9;
		follow.sync(true);
		expect(native.calls).toEqual([[3, true], [3, false], [9, true]]);
	});

	it("stops for a followed list when released, and of nothing otherwise", () => {
		const native = nativeFollow();
		const follow = createNativeFollow(native.module, () => 5);
		follow.release();
		follow.sync(true);
		follow.release();
		follow.release();
		expect(native.calls).toEqual([[5, true], [5, false]]);
	});

	it("does nothing without the native module (iOS, or a binary that predates it)", () => {
		const viewTag = vi.fn(() => 1);
		const follow = createNativeFollow(null, viewTag);
		follow.sync(true);
		follow.release();
		expect(viewTag).not.toHaveBeenCalled();
	});

	it("ignores a native failure", async () => {
		const follow = createNativeFollow({ setFollowing: vi.fn(async () => { throw new Error("gone"); }) }, () => 1);
		expect(() => follow.sync(true)).not.toThrow();
		await Promise.resolve();
	});
});

describe("createNativeFollow following()", () => {
	it("reports following only while native code has it", () => {
		const native = nativeFollow();
		const follow = createNativeFollow(native.module, () => 4);
		expect(follow.following()).toBe(false);
		follow.sync(true);
		expect(follow.following()).toBe(true);
		follow.sync(false);
		expect(follow.following()).toBe(false);
		follow.sync(true);
		follow.release();
		expect(follow.following()).toBe(false);
		expect(createNativeFollow(null, () => 4).following()).toBe(false);
	});
});

describe("createNativeFollow glides", () => {
	it("glides by default and passes Reduce Motion on, once per change", () => {
		const native = nativeFollow();
		const follow = createNativeFollow(native.module, () => 2);
		follow.sync(true);
		follow.sync(true, false);
		follow.sync(true, false);
		follow.sync(true, true);
		expect(native.calls).toEqual([[2, true], [2, true], [2, true]]);
		expect(native.glides).toEqual([true, false, true]);
	});
});

describe("watchedRef", () => {
	it("reports each write that changes the value", () => {
		const onChange = vi.fn();
		const ref = watchedRef(true, onChange);
		ref.current = true;
		expect(onChange).not.toHaveBeenCalled();
		ref.current = false;
		expect(ref.current).toBe(false);
		expect(onChange).toHaveBeenCalledTimes(1);
	});
});
