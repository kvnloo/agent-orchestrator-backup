package store_test

import (
	"context"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestHarnessDefaultsPersistIndependentlyAndReset(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	initial, err := s.GetAppSettings(ctx)
	if err != nil || len(initial.HarnessDefaults) != 0 {
		t.Fatalf("initial defaults = %+v, %v", initial, err)
	}
	var wg sync.WaitGroup
	for _, agent := range []domain.AgentHarness{domain.HarnessCodex, domain.HarnessClaudeCode} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := s.SetHarnessDefault(ctx, agent, domain.HarnessDefault{DisabledModels: []string{string(agent) + "-model"}}, time.Now()); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	saved, err := s.GetAppSettings(ctx)
	if err != nil || len(saved.HarnessDefaults) != 2 {
		t.Fatalf("saved = %+v, %v", saved, err)
	}
	if !slices.Equal(saved.HarnessDefaults["codex"].DisabledModels, []string{"codex-model"}) || !slices.Equal(saved.HarnessDefaults["claude-code"].DisabledModels, []string{"claude-code-model"}) {
		t.Fatalf("defaults lost values: %+v", saved.HarnessDefaults)
	}
	if err := s.SetHarnessDefault(ctx, domain.HarnessCodex, domain.HarnessDefault{}, time.Now()); err != nil {
		t.Fatal(err)
	}
	reset, err := s.GetAppSettings(ctx)
	if err != nil || len(reset.HarnessDefaults) != 1 || reset.HarnessDefaults["claude-code"].IsZero() {
		t.Fatalf("reset changed another harness: %+v, %v", reset, err)
	}
	if reset.DefaultSessionMode != initial.DefaultSessionMode || reset.VersionRefresh != initial.VersionRefresh {
		t.Fatal("harness defaults changed unrelated settings")
	}
}

func TestAgentOrderPersistsAndClears(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	initial, err := s.GetAppSettings(ctx)
	if err != nil || len(initial.AgentOrder) != 0 {
		t.Fatalf("initial agent order = %v, %v", initial.AgentOrder, err)
	}
	order := []string{"opencode-v2", "codex", "opencode"}
	if err := s.SetAgentOrder(ctx, order, time.Now()); err != nil {
		t.Fatal(err)
	}
	saved, err := s.GetAppSettings(ctx)
	if err != nil || !slices.Equal(saved.AgentOrder, order) {
		t.Fatalf("saved agent order = %v, %v", saved.AgentOrder, err)
	}
	if err := s.SetAgentOrder(ctx, nil, time.Now()); err != nil {
		t.Fatal(err)
	}
	cleared, err := s.GetAppSettings(ctx)
	if err != nil || len(cleared.AgentOrder) != 0 {
		t.Fatalf("cleared agent order = %v, %v", cleared.AgentOrder, err)
	}
	if cleared.DefaultSessionMode != initial.DefaultSessionMode {
		t.Fatal("agent order changed unrelated settings")
	}
}
