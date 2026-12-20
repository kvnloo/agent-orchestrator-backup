package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	settingssvc "github.com/aoagents/agent-orchestrator/backend/internal/service/settings"
)

type harnessDefaultSettingsService struct {
	hibernationSettingsService
	defaults   map[string]domain.HarnessDefault
	agentOrder []string
	orderCalls int
}

func (s *harnessDefaultSettingsService) SetAgentOrder(_ context.Context, order []string, expected *[]string) (settingssvc.Snapshot, error) {
	s.orderCalls++
	if expected != nil && !slices.Equal(*expected, s.agentOrder) {
		return settingssvc.Snapshot{}, apierr.Conflict("AGENT_ORDER_CONFLICT", "stale", nil)
	}
	s.agentOrder = order
	return settingssvc.Snapshot{AgentOrder: order}, nil
}

func (s *harnessDefaultSettingsService) Get(context.Context) (settingssvc.Snapshot, error) {
	return settingssvc.Snapshot{HarnessDefaults: s.defaults}, nil
}

func (s *harnessDefaultSettingsService) UpdateHarnessDefault(_ context.Context, agent domain.AgentHarness, disabledModels *[]string, permissions *domain.PermissionMode) (settingssvc.Snapshot, error) {
	if agent != domain.HarnessCodex {
		return settingssvc.Snapshot{}, settingssvc.ErrUnknownHarness
	}
	value := s.defaults[string(agent)]
	if disabledModels != nil {
		value.DisabledModels = *disabledModels
	}
	if permissions != nil {
		value.Permissions = *permissions
	}
	s.defaults[string(agent)] = value
	return settingssvc.Snapshot{HarnessDefaults: s.defaults}, nil
}

func TestSettingsHarnessDefaultPatchRequiresAPreference(t *testing.T) {
	svc := &harnessDefaultSettingsService{defaults: map[string]domain.HarnessDefault{}}
	c := &SettingsController{Svc: svc}
	patch := func(agent, body string) int {
		router := chi.NewRouter()
		router.Patch("/api/v1/settings/harness-defaults/{agent}", c.setHarnessDefault)
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/harness-defaults/"+agent, strings.NewReader(body)))
		return w.Code
	}
	for _, body := range []string{`{}`, `{"model":"gpt-5","effort":"low"}`} {
		if code := patch("codex", body); code != http.StatusBadRequest {
			t.Fatalf("body=%s status=%d", body, code)
		}
	}
	if code := patch("not-an-agent", `{"disabledModels":[]}`); code != http.StatusNotFound {
		t.Fatalf("unknown harness status=%d", code)
	}
	if code := patch("codex", `{"disabledModels":["gpt-5","gpt-5-mini"]}`); code != http.StatusOK {
		t.Fatalf("disabled models status=%d", code)
	}
	if code := patch("codex", `{"permissions":"bypass-permissions"}`); code != http.StatusOK {
		t.Fatalf("permissions status=%d", code)
	}
	want := domain.HarnessDefault{DisabledModels: []string{"gpt-5", "gpt-5-mini"}, Permissions: domain.PermissionModeBypassPermissions}
	if got := svc.defaults["codex"]; !reflect.DeepEqual(got, want) {
		t.Fatalf("after both = %+v", got)
	}
}

func TestSettingsAgentOrderPatch(t *testing.T) {
	svc := &harnessDefaultSettingsService{defaults: map[string]domain.HarnessDefault{}}
	c := &SettingsController{Svc: svc}
	patch := func(body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		c.setAgentOrder(w, httptest.NewRequest(http.MethodPatch, "/api/v1/settings/agent-order", strings.NewReader(body)))
		return w
	}
	for _, body := range []string{`{}`, `{"agentOrder":null}`, `{"agentOrder":"codex"}`} {
		if w := patch(body); w.Code != http.StatusBadRequest || svc.orderCalls != 0 {
			t.Fatalf("body=%s status=%d calls=%d, want 400 and no call", body, w.Code, svc.orderCalls)
		}
	}
	w := patch(`{"agentOrder":["opencode-v2","codex"]}`)
	var got SettingsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if w.Code != http.StatusOK || !reflect.DeepEqual(got.AgentOrder, []string{"opencode-v2", "codex"}) {
		t.Fatalf("status=%d order=%v, want the saved order", w.Code, got.AgentOrder)
	}
	if w := patch(`{"agentOrder":["codex"],"expectedAgentOrder":["claude-code"]}`); w.Code != http.StatusConflict {
		t.Fatalf("stale expected status=%d, want 409", w.Code)
	}
	if w := patch(`{"agentOrder":["codex"],"expectedAgentOrder":["opencode-v2","codex"]}`); w.Code != http.StatusOK {
		t.Fatalf("matching expected status=%d, want 200", w.Code)
	}
	w = patch(`{"agentOrder":[]}`)
	got = SettingsResponse{}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if w.Code != http.StatusOK || len(got.AgentOrder) != 0 {
		t.Fatalf("clear status=%d order=%v, want an empty order", w.Code, got.AgentOrder)
	}
}
