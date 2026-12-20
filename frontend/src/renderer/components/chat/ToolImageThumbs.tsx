/**
 * Small pictures of the images a step read, beside its row or its group's summary,
 * so a reader sees at a glance which screenshots or images the agent looked at.
 *
 * Newly captured image reads carry a session-scoped media path (`detail.readImage`)
 * that works for any image the agent read, inside or outside the worktree. Older
 * records without one (and Cloud sessions) fall back to the workspace's image route
 * when the file sits inside this session's workspace.
 */

import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ConversationActivity } from "../../types/conversation";
import { mediaCrossOrigin } from "../../lib/file-media";
import { MediaGalleryProvider, useMediaGalleryItem } from "../MediaViewer";
import { useChatArtifactFiles, useChatImageSrc, useChatMediaSrc, useChatSessionId, useCloudWorkspaceImageSrc } from "./chat-image-source";
import { AttachmentLightbox } from "./AttachmentLightbox";
import { fileCardPath } from "./ChatFileCard";
import { Pressable } from "../ui/pressable";

const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;
const RASTER_IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico)$/i;
const SESSION_MEDIA_PATH = /^\/api\/v1\/sessions\/[^/?#]+\/media\/[^/?#]+$/;

export interface ToolReadImage {
	/** Original path as passed to the tool, used for the file icon and tooltip. */
	path: string;
	/** Display path for the card header (workspace-relative or ~/...). */
	label: string;
	/** Basename for alt text, labels, and the lightbox title. */
	name: string;
	/** Session-scoped `/api/v1/sessions/{id}/media/{mediaId}` path captured by the daemon. */
	mediaPath?: string;
	/** Workspace-relative path for the `/workspace/file/blob` route (historical/Cloud fallback). */
	workspacePath?: string;
	/** Raw image byte size when reported by the daemon. */
	bytes?: number;
}

/**
 * Whether a tool's result holds an image, by its shape: a result can be a whole file's
 * text, so it is never serialized to look. Items are `{type: "image"}` or wrap one as
 * `{type: "content", content: {type: "image"}}`.
 */
export function hasImageContent(content: unknown): boolean {
	if (!Array.isArray(content)) return false;
	return content.some((item) => {
		if (!item || typeof item !== "object") return false;
		const record = item as { type?: unknown; content?: unknown };
		if (record.type === "image") return true;
		const inner = record.content as { type?: unknown } | undefined;
		return Boolean(inner && typeof inner === "object" && inner.type === "image");
	});
}

function hasTextContent(content: unknown): boolean {
	if (!Array.isArray(content)) return false;
	return content.some((item) => {
		if (!item || typeof item !== "object") return false;
		const record = item as { type?: unknown; text?: unknown; content?: unknown };
		if (record.type === "text" && typeof record.text === "string" && record.text.trim() !== "") return true;
		const inner = record.content as { type?: unknown; text?: unknown } | undefined;
		return Boolean(inner && typeof inner === "object" && inner.type === "text" && typeof inner.text === "string" && inner.text.trim() !== "");
	});
}

function toolInputRecord(detail: NonNullable<ConversationActivity["detail"]>): Record<string, unknown> {
	// Hermes and Codex put tool arguments under `arguments`, which wins over `input` as in mcp-tool.ts.
	const args = detail.arguments;
	if (args && typeof args === "object" && !Array.isArray(args)) return args as Record<string, unknown>;
	if (typeof args === "string" && args.trim()) {
		try {
			const parsed: unknown = JSON.parse(args);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
		} catch {
			// Ignore malformed string arguments.
		}
	}
	if (detail.input && typeof detail.input === "object" && !Array.isArray(detail.input)) {
		return detail.input as Record<string, unknown>;
	}
	return {};
}

function readToolFilePath(activity: ConversationActivity): { path?: string; multi: boolean } {
	const detail = activity.detail;
	if (!detail) return { multi: false };
	const input = toolInputRecord(detail);
	if (Array.isArray(input.paths) && input.paths.length > 1) return { multi: true };
	const locations = (detail as { locations?: unknown }).locations;
	if (Array.isArray(locations) && locations.length > 1) return { multi: true };
	const located = Array.isArray(locations) ? (locations[0] as { path?: unknown } | undefined)?.path : undefined;
	const direct = [input.file_path, input.path, input.Path, input.filePath, input.absolute_path, input.absolutePath, located].find(
		(value): value is string => typeof value === "string" && value !== "",
	);
	if (direct) return { path: direct, multi: false };
	if (detail.toolKind === "read") {
		const match = /^File (.+)$/.exec(activity.summary.trim());
		if (match?.[1]?.trim()) return { path: match[1].trim(), multi: false };
	}
	return { multi: false };
}

function isImageViewTool(detail: NonNullable<ConversationActivity["detail"]>): boolean {
	const name = (detail as { name?: unknown }).name;
	return detail.providerToolName === "imageView" || detail.providerToolName === "view_image" || detail.toolName === "view_image" || name === "view_image";
}

function isFileReadTool(detail: NonNullable<ConversationActivity["detail"]>): boolean {
	if (detail.server || detail.namespace) return false;
	if (detail.providerToolName?.startsWith("mcp__")) return false;
	return detail.toolKind === "read" || detail.providerToolName === "Read" || isImageViewTool(detail);
}

/**
 * The image a completed read step looked at, when it can be displayed from either
 * the daemon's captured media store or this session's workspace.
 */
export function toolReadImage(activity: ConversationActivity, sessionId: string): ToolReadImage | undefined {
	if (activity.activityKind !== "mcp_tool" || activity.status !== "completed") return undefined;
	const detail = activity.detail;
	if (!detail || detail.error || detail.success === false) return undefined;

	const { path: rawPath, multi } = readToolFilePath(activity);
	if (multi) return undefined;

	const captured = detail.readImage;
	if (captured && typeof captured.path === "string" && SESSION_MEDIA_PATH.test(captured.path)) {
		const fallbackName = captured.path.split("/").pop() || "image";
		const path = rawPath || fallbackName;
		const workspacePath = rawPath ? workspaceRelative(rawPath, detail.cwd, sessionId) : undefined;
		const label = rawPath ? fileCardPath(rawPath, { cwd: detail.cwd, summary: activity.summary }) : fallbackName;
		const name = path.replace(/\\/g, "/").split("/").pop() || label;
		const bytes = typeof captured.bytes === "number" && Number.isFinite(captured.bytes) && captured.bytes > 0 ? captured.bytes : undefined;
		return { path, label, name, mediaPath: captured.path, workspacePath, bytes };
	}

	if (!rawPath) return undefined;
	const hasContentImage = hasImageContent(detail.content);
	const imageView = isImageViewTool(detail);
	const isRead = isFileReadTool(detail);
	const matches =
		(hasContentImage && IMAGE_PATH.test(rawPath)) ||
		(imageView && IMAGE_PATH.test(rawPath)) ||
		(isRead && RASTER_IMAGE_PATH.test(rawPath) && !hasTextContent(detail.content) && !detail.output);
	if (!matches) return undefined;

	const workspacePath = workspaceRelative(rawPath, detail.cwd, sessionId);
	if (!workspacePath) return undefined;
	const label = fileCardPath(rawPath, { cwd: detail.cwd, summary: activity.summary });
	const name = workspacePath.split("/").pop() || workspacePath;
	return { path: rawPath, label, name, workspacePath };
}

/** The workspace-relative path of the image a tool call read, when it read one inside this session's workspace. */
export function toolImagePath(activity: ConversationActivity, sessionId: string): string | undefined {
	return toolReadImage(activity, sessionId)?.workspacePath;
}

/**
 * An Orchestrator worktree path: the session it belongs to, and the rest. A project
 * orchestrator's worktree sits one level deeper, under `orchestrator/`.
 */
const AO_WORKTREE = /^.*\/\.ao\/(?:[^/]+\/)*worktrees\/[^/]+\/(?:orchestrator\/)?([^/]+)(?:\/(.*))?$/;

/**
 * A path as this session's workspace names it, from its root. Another session's
 * worktree has files of the same names, so only this session's is taken. A relative
 * path is relative to the step's folder, which may be a subfolder of the workspace.
 */
function workspaceRelative(path: string, cwd: string | undefined, sessionId: string): string | undefined {
	const normalized = path.replace(/\\/g, "/");
	const dir = cwd?.replace(/\\/g, "/").replace(/\/$/, "");
	const inWorktree = dir ? AO_WORKTREE.exec(dir) : null;
	// Where the step ran, within this session's worktree ("" at its root).
	const sub = inWorktree && inWorktree[1] === sessionId ? (inWorktree[2] ?? "") : undefined;
	if (!normalized.startsWith("/") && !/^[A-Za-z]:\//.test(normalized)) {
		// Relative to another session's worktree, it names that session's file.
		if (inWorktree && inWorktree[1] !== sessionId) return undefined;
		const relative = normalized.replace(/^\.\//, "");
		return sub ? `${sub}/${relative}` : relative;
	}
	const own = AO_WORKTREE.exec(normalized);
	if (own) return own[1] === sessionId && own[2] ? own[2] : undefined;
	// A step outside an Orchestrator worktree ran in the workspace itself.
	if (dir && !inWorktree && normalized.startsWith(`${dir}/`)) return normalized.slice(dir.length + 1);
	return undefined;
}

/** Up to `max` of the images these steps read, once each. */
function toolReadImages(activities: readonly ConversationActivity[], sessionId: string, max: number, cloud: boolean): ToolReadImage[] {
	const images: ToolReadImage[] = [];
	const seen = new Set<string>();
	for (const activity of activities) {
		const image = toolReadImage(activity, sessionId);
		if (!image) continue;
		if (cloud && !image.workspacePath) continue;
		const key = image.workspacePath ?? image.path;
		if (seen.has(key)) continue;
		seen.add(key);
		images.push(image);
		if (images.length === max) break;
	}
	return images;
}

/**
 * A step row's button with small pictures of the images its steps read beside it.
 * Each picture opens its image in the same preview as a composer attachment, so it
 * sits next to the row's button rather than inside it; a click on the rest of the
 * line still opens the row. `children` gets whether pictures follow, so the button
 * can stop filling the line.
 */
export function ToolImageThumbsRow({
	activities,
	onToggle,
	max = 3,
	children,
}: {
	activities: readonly ConversationActivity[];
	onToggle?: () => void;
	max?: number;
	children: (withThumbs: boolean) => ReactNode;
}) {
	const sessionId = useChatSessionId();
	const cloud = Boolean(useChatArtifactFiles()?.cloud);
	// Looked up again only when the steps change, not on every live tick.
	const images = useMemo(() => (sessionId ? toolReadImages(activities, sessionId, max, cloud) : []), [activities, sessionId, max, cloud]);
	if (images.length === 0) return <>{children(false)}</>;
	return (
		// The line past the pictures is the row's too, as it is for a row without them.
		<div
			className="group/cmdrow flex min-h-7 min-w-0 items-center"
			data-pointer-control={onToggle ? "" : undefined}
			onClick={(event) => {
				if (event.target === event.currentTarget) onToggle?.();
			}}
		>
			{children(true)}
			<span data-tool-image-thumbs="" className="ml-1 flex shrink-0 items-center gap-1">
				<MediaGalleryProvider>
					{images.map((image) => <ToolImageThumb key={image.mediaPath ?? image.workspacePath ?? image.path} image={image} />)}
				</MediaGalleryProvider>
			</span>
		</div>
	);
}

function ToolImageThumb({ image }: { image: ToolReadImage }) {
	if (useChatArtifactFiles()?.cloud) {
		return image.workspacePath ? <CloudToolImageThumb name={image.name} workspacePath={image.workspacePath} /> : null;
	}
	return <LocalToolImageThumb image={image} />;
}

function LocalToolImageThumb({ image }: { image: ToolReadImage }) {
	const mediaSrc = useChatMediaSrc(image.mediaPath);
	const workspaceSrc = useChatImageSrc(image.workspacePath);
	const [failedMediaSrc, setFailedMediaSrc] = useState<string | null>(null);
	const usingMedia = Boolean(mediaSrc && mediaSrc !== failedMediaSrc);
	const src = usingMedia ? mediaSrc : workspaceSrc;
	return (
		<ToolImageThumbView
			name={image.name}
			src={src}
			onMediaFallback={usingMedia && workspaceSrc ? () => setFailedMediaSrc(mediaSrc ?? null) : undefined}
		/>
	);
}

function CloudToolImageThumb({ name, workspacePath }: { name: string; workspacePath: string }) {
	return <ToolImageThumbView name={name} src={useCloudWorkspaceImageSrc(workspacePath)} />;
}

function ToolImageThumbView({ name, src, onMediaFallback }: { name: string; src: string | undefined; onMediaFallback?: () => void }) {
	const { t } = useTranslation();
	// The source that failed, not a flag: a repaired image's new source gets its own attempt.
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const galleryId = useId();
	const usable = Boolean(src && src !== failedSrc);
	const openInGallery = useMediaGalleryItem(
		galleryId,
		usable && src ? { kind: "image", src, name } : null,
		triggerRef,
	);
	if (!src || src === failedSrc) return null;
	return (
		<>
			<Pressable
				ref={triggerRef}
				type="button"
				onClick={() => {
					if (openInGallery) openInGallery();
					else setOpen(true);
				}}
				aria-label={t("chat.image.open", { name })}
				title={name}
				className="text-center block shrink-0 cursor-zoom-in rounded-xs outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
			>
				<img
					// The daemon serves workspace and media files only to the app's own requests,
					// so ask as the chat's other images do; a plain image request is refused.
					crossOrigin={mediaCrossOrigin(src)}
					src={src}
					alt=""
					loading="lazy"
					decoding="async"
					draggable={false}
					onError={() => {
						if (onMediaFallback) onMediaFallback();
						else setFailedSrc(src);
					}}
					className="block h-5 w-8 rounded-xs bg-surface object-cover object-top ring-1 ring-border"
				/>
			</Pressable>
			{openInGallery ? null : <AttachmentLightbox open={open} onOpenChange={setOpen} kind="image" src={src} name={name} />}
		</>
	);
}
