import { describe, expect, it } from "vitest";
import { appI18n } from "../i18n";
import { CloudCpAuthError, CloudCpError } from "./cloud-cp/errors";
import { describeCloudError } from "./cloud-error-copy";

const t = appI18n.t;

describe("describeCloudError", () => {
	it("keeps an app error's own message and offers no Cloud detail", () => {
		expect(describeCloudError(new Error("send failed"), t, "fallback")).toEqual({ summary: "send failed", retryable: false });
		expect(describeCloudError("nope", t, "fallback")).toEqual({ summary: "fallback", retryable: false });
	});

	it.each([
		[new CloudCpAuthError("token rejected", { status: 401 }), "Your Cloud session expired. Sign in again, then retry.", false],
		[new CloudCpError("fetch failed", { status: 0 }), "Couldn't reach AO Cloud. Check your connection, then retry.", true],
		[new CloudCpError("forbidden", { status: 403 }), "You don't have access to this in AO Cloud. Ask a workspace admin for access.", false],
		[new CloudCpError("missing", { status: 404, code: "not_found" }), "AO Cloud no longer has this. Refresh, then retry.", true],
		[new CloudCpError("stale", { status: 409 }), "This changed in AO Cloud since you opened it. Reload it, then retry.", true],
		[new CloudCpError("name is required", { status: 422, code: "validation_error" }), "name is required", false],
		[new CloudCpError("slow down", { status: 429 }), "AO Cloud is busy. Wait a moment, then retry.", true],
		[new CloudCpError("boom", { status: 502 }), "AO Cloud ran into a problem. Retry in a moment.", true],
		[new CloudCpError("teapot", { status: 418 }), "fallback", true],
	])("explains %s", (error, summary, retryable) => {
		expect(describeCloudError(error, t, "fallback")).toMatchObject({ summary, retryable });
	});

	it("keeps the raw message, code, status and request id as the detail", () => {
		const copy = describeCloudError(new CloudCpError("upstream timeout", { status: 503, code: "worker_unavailable", requestId: "req-1" }), t, "fallback");
		expect(copy.detail).toBe("upstream timeout\ncode: worker_unavailable\nstatus: 503\nrequest: req-1");
	});
});
