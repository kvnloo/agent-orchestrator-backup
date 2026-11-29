import type { TFunction } from "i18next";
import { CloudCpAuthError, CloudCpError } from "./cloud-cp/errors";

export type CloudErrorCopy = {
	/** One sentence a person can act on. */
	summary: string;
	/** The control plane's own words, code and request id, for a disclosure or a bug report. */
	detail?: string;
	/** Whether trying the same action again can succeed. */
	retryable: boolean;
};

// Explains a control-plane failure by its status and the codes the client
// already branches on. Anything that is not a CloudCpError keeps its own
// message: those come from this app and already say what happened.
export function describeCloudError(error: unknown, t: TFunction, fallback: string): CloudErrorCopy {
	if (!(error instanceof CloudCpError)) {
		return { summary: error instanceof Error && error.message ? error.message : fallback, retryable: false };
	}
	const detail = [
		error.message,
		error.code ? `code: ${error.code}` : undefined,
		error.status ? `status: ${error.status}` : undefined,
		error.requestId ? `request: ${error.requestId}` : undefined,
	].filter(Boolean).join("\n");
	const copy = (summary: string, retryable: boolean): CloudErrorCopy => ({ summary, detail, retryable });
	if (error instanceof CloudCpAuthError || error.status === 401) return copy(t("cloudError.signedOut"), false);
	if (error.status === 0) return copy(t("cloudError.unreachable"), true);
	if (error.status === 403) return copy(t("cloudError.forbidden"), false);
	if (error.status === 404 || error.code === "not_found") return copy(t("cloudError.notFound"), true);
	if (error.status === 409) return copy(t("cloudError.conflict"), true);
	// A validation failure's message names the field and what is wrong with it.
	if (error.code === "validation_error" && error.message) return copy(error.message, false);
	if (error.status === 429) return copy(t("cloudError.rateLimited"), true);
	if (error.status >= 500) return copy(t("cloudError.server"), true);
	return copy(fallback, true);
}
