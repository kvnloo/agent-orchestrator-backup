package chat_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/mediadetect"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type mediaDetail struct {
	Event string `json:"event"`
	Media struct {
		ID       string `json:"id"`
		Kind     string `json:"kind"`
		MIMEType string `json:"mimeType"`
		Title    string `json:"title"`
		Caption  string `json:"caption"`
		Filename string `json:"filename"`
		Bytes    int64  `json:"bytes"`
		Path     string `json:"path"`
		Width    int    `json:"width"`
		Height   int    `json:"height"`
	} `json:"media"`
}

func mediaRows(s store.ConversationSnapshot) []domain.ConversationActivity {
	var rows []domain.ConversationActivity
	for _, a := range s.Activities {
		var d mediaDetail
		if a.Kind == domain.ActivityKindSystem && json.Unmarshal(a.Detail, &d) == nil && d.Event == "media" {
			rows = append(rows, a)
		}
	}
	return rows
}

func sampleMP4() []byte {
	buf := make([]byte, 24)
	binary.BigEndian.PutUint32(buf[:4], 24)
	copy(buf[4:8], "ftyp")
	copy(buf[8:12], "isom")
	copy(buf[16:20], "iso2")
	copy(buf[20:24], "avc1")
	return buf
}

func samplePNG() []byte {
	return []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde")
}

func TestPublishMediaPhotoAndVideoOnRunningTurn(t *testing.T) {
	h, _ := steerHarness(t)
	ctx := context.Background()

	videoBytes := sampleMP4()
	uploadID, _, err := h.renders.Upload(ctx, bytes.NewReader(videoBytes))
	if err != nil {
		t.Fatalf("Upload: %v", err)
	}

	res, err := h.svc.PublishMedia(ctx, testSession, chatsvc.MediaInput{
		UploadID: uploadID,
		Title:    "  Login demo  ",
		Caption:  "Smooth transition after fix",
		Filename: "/tmp/demo.mp4",
		Artifact: true,
	})
	if err != nil {
		t.Fatalf("PublishMedia video: %v", err)
	}
	if res.Kind != mediadetect.KindVideo || res.MIMEType != "video/mp4" || res.Bytes != int64(len(videoBytes)) {
		t.Fatalf("result = %+v", res)
	}
	wantPath := "/api/v1/sessions/" + string(testSession) + "/media/" + res.MediaID
	if res.Path != wantPath {
		t.Fatalf("path = %q, want %q", res.Path, wantPath)
	}
	if res.ArtifactPath == "" || filepath.Base(res.ArtifactPath) != "Login demo.mp4" {
		t.Fatalf("ArtifactPath = %q, want Login demo.mp4", res.ArtifactPath)
	}
	artData, err := os.ReadFile(res.ArtifactPath)
	if err != nil || !bytes.Equal(artData, videoBytes) {
		t.Fatalf("artifact bytes mismatch: err=%v len=%d", err, len(artData))
	}

	// Open canonical media file and verify contents.
	f, _, err := h.renders.OpenMedia(ctx, testSession, res.MediaID)
	if err != nil {
		t.Fatalf("OpenMedia: %v", err)
	}
	stored, _ := io.ReadAll(f)
	_ = f.Close()
	if !bytes.Equal(stored, videoBytes) {
		t.Fatalf("stored video bytes mismatch")
	}

	// Also test inline photo bytes directly.
	photoBytes := samplePNG()
	photoRes, err := h.svc.PublishMedia(ctx, testSession, chatsvc.MediaInput{
		Data:     photoBytes,
		Filename: "screenshot.png",
	})
	if err != nil {
		t.Fatalf("PublishMedia photo: %v", err)
	}
	if photoRes.Kind != mediadetect.KindImage || photoRes.MIMEType != "image/png" {
		t.Fatalf("photo result = %+v", photoRes)
	}

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(mediaRows(s)) == 2 })
	rows := mediaRows(snapshot)
	var first, second mediaDetail
	_ = json.Unmarshal(rows[0].Detail, &first)
	_ = json.Unmarshal(rows[1].Detail, &second)
	if first.Media.ID != res.MediaID || first.Media.Caption != "Smooth transition after fix" || first.Media.Filename != "demo.mp4" {
		t.Errorf("first media detail = %+v", first)
	}
	if second.Media.ID != photoRes.MediaID || second.Media.Title != "screenshot.png" {
		t.Errorf("second media detail = %+v", second)
	}
	// A photo records its pixel size so the thread can hold its box while it
	// loads; this video has no track header (no moov box), so it records none.
	if second.Media.Width != 1 || second.Media.Height != 1 {
		t.Errorf("photo size = %dx%d, want 1x1", second.Media.Width, second.Media.Height)
	}
	if first.Media.Width != 0 || first.Media.Height != 0 {
		t.Errorf("video size = %dx%d, want none", first.Media.Width, first.Media.Height)
	}
}

func TestPublishMediaRejectsNonMediaAndCleansUpOnNoActiveTurn(t *testing.T) {
	h, _ := steerHarness(t)
	ctx := context.Background()

	// Disguised text file must be rejected by magic bytes.
	if _, err := h.svc.PublishMedia(ctx, testSession, chatsvc.MediaInput{
		Data:     []byte("not a real png file"),
		Filename: "secret.png",
	}); !errors.Is(err, chatsvc.ErrMediaInvalid) {
		t.Fatalf("non-media err = %v, want ErrMediaInvalid", err)
	}

	// Idle session must return ErrNoActiveTurn and leave no orphan files.
	idle := newHarnessForHarness(t, domain.HarnessCodex)
	if _, err := idle.svc.PublishMedia(ctx, testSession, chatsvc.MediaInput{
		Data:     samplePNG(),
		Filename: "late.png",
	}); !errors.Is(err, chatsvc.ErrNoActiveTurn) {
		t.Fatalf("idle publish err = %v, want ErrNoActiveTurn", err)
	}
	entries, _ := os.ReadDir(filepath.Join(idle.rendersDir, "attachments", string(testSession)))
	if len(entries) != 0 {
		t.Fatalf("orphan media files: %v", entries)
	}
}

func TestCaptureReadImageFromEventBytesAndDiskOutsideWorkspace(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "check images", ClientMessageID: "read-img-turn"}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	h.conv.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"})

	pngBytes := samplePNG()
	outsideDir := t.TempDir()
	outsidePNG := filepath.Join(outsideDir, "outside.png")
	if err := os.WriteFile(outsidePNG, pngBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	fakePNG := filepath.Join(outsideDir, "fake.png")
	if err := os.WriteFile(fakePNG, []byte("plain text pretending to be png"), 0o600); err != nil {
		t.Fatal(err)
	}
	plainSVG := filepath.Join(outsideDir, "icon.svg")
	if err := os.WriteFile(plainSVG, []byte(`<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>`), 0o600); err != nil {
		t.Fatal(err)
	}

	mustJSON := func(v any) []byte {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}

	// 1. ACP read with raw image bytes on event (e.g. Claude / Antigravity reading /tmp/shot.png).
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventActivityCompleted, ProviderTurnID: "provider-turn-1", ProviderItemID: "item-bytes",
		ActivityKind: domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusCompleted,
		Summary:   "Read /tmp/shot.png",
		Detail:    mustJSON(map[string]any{"protocol": "acp", "toolKind": "read", "providerToolName": "Read", "input": map[string]any{"file_path": "/tmp/shot.png"}}),
		ReadImage: &ports.ChatEventImage{Data: pngBytes, MIMEType: "image/png"},
	})
	// Duplicate completion for the same provider item must reuse the cached readImage without writing a second file.
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventActivityCompleted, ProviderTurnID: "provider-turn-1", ProviderItemID: "item-bytes",
		ActivityKind: domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusCompleted,
		Summary:   "Read /tmp/shot.png",
		Detail:    mustJSON(map[string]any{"protocol": "acp", "toolKind": "read", "providerToolName": "Read", "input": map[string]any{"file_path": "/tmp/shot.png"}}),
		ReadImage: &ports.ChatEventImage{Data: pngBytes, MIMEType: "image/png"},
	})
	// 2. Outside-workspace disk read without event bytes (Codex imageView / Antigravity Path).
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventActivityCompleted, ProviderTurnID: "provider-turn-1", ProviderItemID: "item-disk",
		ActivityKind: domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusCompleted,
		Summary: "File " + outsidePNG,
		Detail:  mustJSON(map[string]any{"protocol": "acp", "toolKind": "read", "input": map[string]any{"Path": outsidePNG}}),
	})
	// 3. Disguised non-image file must be rejected by magic-byte detection.
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventActivityCompleted, ProviderTurnID: "provider-turn-1", ProviderItemID: "item-fake",
		ActivityKind: domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusCompleted,
		Summary: "Read " + fakePNG,
		Detail:  mustJSON(map[string]any{"protocol": "acp", "toolKind": "read", "providerToolName": "Read", "input": map[string]any{"file_path": fakePNG}}),
	})
	// 4. Plain SVG read as XML text without image evidence stays text (no readImage).
	h.conv.emit(ports.ChatEvent{
		Kind: ports.ChatEventActivityCompleted, ProviderTurnID: "provider-turn-1", ProviderItemID: "item-svg-text",
		ActivityKind: domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusCompleted,
		Summary: "Read " + plainSVG,
		Detail:  mustJSON(map[string]any{"protocol": "acp", "toolKind": "read", "providerToolName": "Read", "input": map[string]any{"file_path": plainSVG}, "output": "1\t<svg/>"}),
	})

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		seen := map[string]bool{}
		for _, a := range s.Activities {
			if a.ProviderItemID != "" {
				seen[a.ProviderItemID] = true
			}
		}
		return seen["item-bytes"] && seen["item-disk"] && seen["item-fake"] && seen["item-svg-text"]
	})

	type readImageEnvelope struct {
		ReadImage *struct {
			Path     string `json:"path"`
			MIMEType string `json:"mimeType"`
			Bytes    int64  `json:"bytes"`
		} `json:"readImage"`
	}
	byItem := map[string]readImageEnvelope{}
	for _, a := range snapshot.Activities {
		if a.ProviderItemID != "" {
			var env readImageEnvelope
			_ = json.Unmarshal(a.Detail, &env)
			byItem[a.ProviderItemID] = env
		}
	}

	prefix := "/api/v1/sessions/" + string(testSession) + "/media/"
	for _, itemID := range []string{"item-bytes", "item-disk"} {
		img := byItem[itemID].ReadImage
		if img == nil || !strings.HasPrefix(img.Path, prefix) || img.MIMEType != "image/png" || img.Bytes != int64(len(pngBytes)) {
			t.Fatalf("%s readImage = %+v", itemID, img)
		}
		mediaID := strings.TrimPrefix(img.Path, prefix)
		f, _, err := h.renders.OpenMedia(ctx, testSession, mediaID)
		if err != nil {
			t.Fatalf("%s OpenMedia(%q): %v", itemID, mediaID, err)
		}
		got, _ := io.ReadAll(f)
		_ = f.Close()
		if !bytes.Equal(got, pngBytes) {
			t.Fatalf("%s stored bytes mismatch", itemID)
		}
	}

	if byItem["item-fake"].ReadImage != nil {
		t.Fatalf("fake png was captured: %+v", byItem["item-fake"].ReadImage)
	}
	if byItem["item-svg-text"].ReadImage != nil {
		t.Fatalf("plain svg text read was captured as image: %+v", byItem["item-svg-text"].ReadImage)
	}

	// Only 2 media files should exist on disk (item-bytes deduplicated, item-disk captured).
	entries, err := os.ReadDir(filepath.Join(h.rendersDir, "attachments", string(testSession)))
	if err != nil {
		t.Fatalf("ReadDir attachments: %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("stored media file count = %d, want 2: %v", len(entries), entries)
	}
}
