package chat

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/mediadetect"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// readImageCapture returns an enriched event whose detail records a durable
// session media path for an image the agent read, along with the newly stored
// media ID (empty when nothing was written) and the readImage metadata map.
//
// It prefers image bytes already returned by the harness (event.ReadImage) and
// otherwise reads the regular image file from disk. Every image is verified by
// its magic bytes via mediadetect.Detect and capped at maxMediaImageBytes, so
// non-image files (such as source code or secrets) are never captured.
func captureReadImage(
	ctx context.Context,
	media MediaFiles,
	sessionID domain.SessionID,
	workspacePath string,
	newID IDFactory,
	event ports.ChatEvent,
) (ports.ChatEvent, string, map[string]any) {
	if media == nil || sessionID == "" || newID == nil {
		return event, "", nil
	}
	if event.Kind != ports.ChatEventActivityCompleted ||
		event.ActivityKind != domain.ActivityKindMCPTool ||
		(event.ActivityStatus != "" && event.ActivityStatus != domain.ActivityStatusCompleted) {
		return event, "", nil
	}
	detailMap, ok := decodeActivityDetail(event.Detail)
	if !ok {
		return event, "", nil
	}
	if _, exists := detailMap["readImage"]; exists {
		return event, "", nil
	}
	if errText, _ := detailMap["error"].(string); strings.TrimSpace(errText) != "" {
		return event, "", nil
	}
	if success, ok := detailMap["success"].(bool); ok && !success {
		return event, "", nil
	}
	if !isFileReadToolDetail(detailMap) {
		return event, "", nil
	}

	filePath, single := extractReadToolPath(detailMap, event.Summary)
	if !single {
		return event, "", nil
	}
	hasEventBytes := event.ReadImage != nil && len(event.ReadImage.Data) > 0
	ext := strings.ToLower(filepath.Ext(filePath))
	hasExplicitImage := hasEventBytes || detailHasImageContent(detailMap) || isImageViewToolDetail(detailMap)
	if !hasEventBytes {
		if filePath == "" {
			return event, "", nil
		}
		if !isRasterImageExt(ext) && (ext != ".svg" || !hasExplicitImage) {
			return event, "", nil
		}
	}

	var (
		mediaID string
		format  mediadetect.Format
		size    int64
		stored  bool
	)
	if hasEventBytes {
		mediaID, format, size, stored = storeReadImageBytes(ctx, media, sessionID, newID, event.ReadImage.Data)
	}
	if !stored && filePath != "" && (isRasterImageExt(ext) || (ext == ".svg" && hasExplicitImage)) {
		cwd, _ := detailMap["cwd"].(string)
		if absPath := resolveReadImageDiskPath(filePath, cwd, workspacePath); absPath != "" {
			mediaID, format, size, stored = storeReadImageFile(ctx, media, sessionID, newID, absPath)
		}
	}
	if !stored {
		return event, "", nil
	}

	meta := map[string]any{
		"path":     "/api/v1/sessions/" + url.PathEscape(string(sessionID)) + "/media/" + url.PathEscape(mediaID),
		"mimeType": format.MIMEType,
		"bytes":    size,
	}
	enriched, err := attachReadImageDetail(detailMap, meta)
	if err != nil {
		_ = media.RemoveMedia(context.WithoutCancel(ctx), sessionID, mediaID)
		return event, "", nil
	}
	event.Detail = enriched
	return event, mediaID, meta
}

func attachCachedReadImage(event ports.ChatEvent, meta map[string]any) ports.ChatEvent {
	detailMap, ok := decodeActivityDetail(event.Detail)
	if !ok {
		return event
	}
	if _, exists := detailMap["readImage"]; exists {
		return event
	}
	enriched, err := attachReadImageDetail(detailMap, meta)
	if err != nil {
		return event
	}
	event.Detail = enriched
	return event
}

func attachReadImageDetail(detailMap, meta map[string]any) ([]byte, error) {
	detailMap["readImage"] = meta
	return json.Marshal(detailMap)
}

func decodeActivityDetail(raw []byte) (map[string]any, bool) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil, false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var detailMap map[string]any
	if err := dec.Decode(&detailMap); err != nil || detailMap == nil {
		return nil, false
	}
	return detailMap, true
}

func isFileReadToolDetail(detailMap map[string]any) bool {
	if server, _ := detailMap["server"].(string); strings.TrimSpace(server) != "" {
		return false
	}
	if ns, _ := detailMap["namespace"].(string); strings.TrimSpace(ns) != "" {
		return false
	}
	providerTool, _ := detailMap["providerToolName"].(string)
	if strings.HasPrefix(providerTool, "mcp__") {
		return false
	}
	if providerTool == "Read" || providerTool == "imageView" {
		return true
	}
	if toolKind, _ := detailMap["toolKind"].(string); toolKind == "read" {
		return true
	}
	return isImageViewToolDetail(detailMap)
}

func isImageViewToolDetail(detailMap map[string]any) bool {
	if providerTool, _ := detailMap["providerToolName"].(string); providerTool == "imageView" || providerTool == "view_image" {
		return true
	}
	if toolName, _ := detailMap["toolName"].(string); toolName == "view_image" {
		return true
	}
	if name, _ := detailMap["name"].(string); name == "view_image" {
		return true
	}
	return false
}

// extractReadToolPath reads the single file path a read tool acted on.
// Returns single=false when the call targets multiple paths.
func extractReadToolPath(detailMap map[string]any, summary string) (string, bool) {
	var input map[string]any
	if args, ok := detailMap["arguments"].(map[string]any); ok {
		input = args
	} else if argsStr, ok := detailMap["arguments"].(string); ok && strings.TrimSpace(argsStr) != "" {
		var parsed map[string]any
		if json.Unmarshal([]byte(argsStr), &parsed) == nil {
			input = parsed
		}
	} else if rawInput, ok := detailMap["input"].(map[string]any); ok {
		input = rawInput
	}
	if input != nil {
		if paths, ok := input["paths"].([]any); ok && len(paths) > 1 {
			return "", false
		}
	}
	var located string
	if locations, ok := detailMap["locations"].([]any); ok {
		if len(locations) > 1 {
			return "", false
		}
		if len(locations) == 1 {
			if loc, ok := locations[0].(map[string]any); ok {
				located, _ = loc["path"].(string)
			}
		}
	}
	for _, key := range []string{"file_path", "path", "Path", "filePath", "absolute_path", "absolutePath"} {
		if val, ok := input[key].(string); ok && val != "" {
			return val, true
		}
	}
	if located != "" {
		return located, true
	}
	if toolKind, _ := detailMap["toolKind"].(string); toolKind == "read" {
		trimmed := strings.TrimSpace(summary)
		if rest, ok := strings.CutPrefix(trimmed, "File "); ok && strings.TrimSpace(rest) != "" {
			return strings.TrimSpace(rest), true
		}
	}
	return "", true
}

func detailHasImageContent(detailMap map[string]any) bool {
	content, ok := detailMap["content"].([]any)
	if !ok {
		return false
	}
	for _, item := range content {
		rec, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if rec["type"] == "image" {
			return true
		}
		if inner, ok := rec["content"].(map[string]any); ok && inner["type"] == "image" {
			return true
		}
	}
	return false
}

func isRasterImageExt(ext string) bool {
	switch ext {
	case ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".ico":
		return true
	default:
		return false
	}
}

func resolveReadImageDiskPath(rawPath, cwd, workspacePath string) string {
	path := rawPath
	if path == "" {
		return ""
	}
	if strings.HasPrefix(path, "~/") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			path = filepath.Join(home, path[2:])
		}
	}
	if !filepath.IsAbs(path) {
		base := workspacePath
		if cwd != "" && filepath.IsAbs(cwd) {
			base = cwd
		}
		if base == "" {
			return ""
		}
		path = filepath.Join(base, path)
	}
	return filepath.Clean(path)
}

func storeReadImageBytes(
	ctx context.Context,
	media MediaFiles,
	sessionID domain.SessionID,
	newID IDFactory,
	data []byte,
) (string, mediadetect.Format, int64, bool) {
	if len(data) == 0 || int64(len(data)) > maxMediaImageBytes {
		return "", mediadetect.Format{}, 0, false
	}
	format, ok := mediadetect.Detect(data[:min(len(data), mediadetect.SniffBytes)], "")
	if !ok || format.Kind != mediadetect.KindImage {
		return "", mediadetect.Format{}, 0, false
	}
	mediaID := newID() + format.Ext
	if err := media.PutMedia(ctx, sessionID, mediaID, bytes.NewReader(data), maxMediaImageBytes); err != nil {
		return "", mediadetect.Format{}, 0, false
	}
	return mediaID, format, int64(len(data)), true
}

func storeReadImageFile(
	ctx context.Context,
	media MediaFiles,
	sessionID domain.SessionID,
	newID IDFactory,
	absPath string,
) (string, mediadetect.Format, int64, bool) {
	file, err := os.Open(absPath) //nolint:gosec // read-only snapshot of an image the agent read; verified by magic bytes below.
	if err != nil {
		return "", mediadetect.Format{}, 0, false
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxMediaImageBytes {
		return "", mediadetect.Format{}, 0, false
	}
	prefix, err := io.ReadAll(io.LimitReader(file, mediadetect.SniffBytes))
	if err != nil || len(prefix) == 0 {
		return "", mediadetect.Format{}, 0, false
	}
	format, ok := mediadetect.Detect(prefix, "")
	if !ok || format.Kind != mediadetect.KindImage {
		return "", mediadetect.Format{}, 0, false
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return "", mediadetect.Format{}, 0, false
	}
	mediaID := newID() + format.Ext
	if err := media.PutMedia(ctx, sessionID, mediaID, io.LimitReader(file, maxMediaImageBytes+1), maxMediaImageBytes); err != nil {
		return "", mediadetect.Format{}, 0, false
	}
	return mediaID, format, info.Size(), true
}

// prepareReadImage attaches a durable session media path to a completed
// image-read activity, reusing an earlier capture for the same provider item
// when one exists.
func (c *Controller) prepareReadImage(ctx context.Context, event ports.ChatEvent) (ports.ChatEvent, string, map[string]any) {
	if event.Kind != ports.ChatEventActivityCompleted ||
		event.ActivityKind != domain.ActivityKindMCPTool ||
		event.ActivityStatus != domain.ActivityStatusCompleted {
		return event, "", nil
	}
	if event.ProviderItemID != "" {
		c.mu.Lock()
		cached := c.capturedReadImages[event.ProviderItemID]
		c.mu.Unlock()
		if cached != nil {
			return attachCachedReadImage(event, cached), "", nil
		}
	}
	return captureReadImage(ctx, c.media, c.sessionID, c.workspacePath, c.newID, event)
}

func (c *Controller) rememberReadImage(itemID string, meta map[string]any) {
	if itemID == "" || meta == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.capturedReadImages == nil {
		c.capturedReadImages = map[string]map[string]any{}
	}
	c.capturedReadImages[itemID] = meta
}
