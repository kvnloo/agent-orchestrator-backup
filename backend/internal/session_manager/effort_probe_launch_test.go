package sessionmanager

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	agentsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/agent"
)

// noBinaryAgent supplies only the embedded Agent surface; it deliberately does
// not implement AgentBinaryResolver, so the probe records the model's levels
// without resolving or running a CLI.
type noBinaryAgent struct {
	ports.Agent
}

type probeLaunchDiscoverer struct {
	mu        sync.Mutex
	catalog   ports.AgentModelCatalog
	efforts   ports.AgentModelEfforts
	probeErrs error
	probed    []string
}

func (d *probeLaunchDiscoverer) Discover(_ context.Context, request ports.AgentModelDiscoveryRequest) (ports.AgentModelCatalog, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	catalog := d.catalog
	if catalog.AgentID == "" {
		catalog.AgentID = request.AgentID
	}
	if catalog.FetchedAt.IsZero() {
		catalog.FetchedAt = time.Now().UTC()
	}
	return catalog, nil
}

func (d *probeLaunchDiscoverer) CatalogFingerprint(context.Context, ports.AgentModelDiscoveryRequest) string {
	return "v1"
}

func (d *probeLaunchDiscoverer) Manual(agentID string) ports.AgentModelCatalog {
	return ports.AgentModelCatalog{
		AgentID:          agentID,
		SelectionMode:    ports.ModelSelectionCatalog,
		Models:           []ports.AgentModelInfo{},
		CustomModelEntry: ports.CustomModelEntryDirect,
		AllowCustom:      true,
		Source:           "manual",
		FetchedAt:        time.Now().UTC(),
	}
}

func (d *probeLaunchDiscoverer) ProbeModelEfforts(_ context.Context, request ports.AgentModelDiscoveryRequest) (ports.AgentModelEfforts, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.probed = append(d.probed, request.Model)
	if d.probeErrs != nil {
		return ports.AgentModelEfforts{}, d.probeErrs
	}
	return d.efforts, nil
}

type probeLaunchCache struct {
	mu      sync.RWMutex
	records map[string]ports.CachedAgentModelCatalog
}

func (c *probeLaunchCache) GetAgentModelCatalog(_ context.Context, agentID, projectID string) (ports.CachedAgentModelCatalog, bool, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	record, ok := c.records[agentID+"\x00"+projectID]
	return record, ok, nil
}

func (c *probeLaunchCache) ListAgentModelCatalogsByAgent(_ context.Context, agentID string) ([]ports.CachedAgentModelCatalog, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	records := make([]ports.CachedAgentModelCatalog, 0)
	for _, record := range c.records {
		if record.AgentID == agentID {
			records = append(records, record)
		}
	}
	return records, nil
}

func (c *probeLaunchCache) UpsertAgentModelCatalog(_ context.Context, record ports.CachedAgentModelCatalog) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.records == nil {
		c.records = map[string]ports.CachedAgentModelCatalog{}
	}
	c.records[record.AgentID+"\x00"+record.ProjectID] = record
	return nil
}

// Regression for #12060: the task composer probes a non-default OpenCode model
// and sends the preselected level at launch. Launch validation reads the saved
// model catalog, so the probe's levels must make that same level accepted while
// a level the probe did not offer stays refused.
func TestResolveAgentConfigAcceptsFreshlyProbedOpenCodeEffort(t *testing.T) {
	ctx := context.Background()
	const modelID = "opencode-go/muse-ember-1.1-free"
	discoverer := &probeLaunchDiscoverer{
		catalog: ports.AgentModelCatalog{
			SelectionMode: ports.ModelSelectionCatalog,
			Models: []ports.AgentModelInfo{
				{ID: "opencode-go/big-pickle", Label: "Big Pickle", IsDefault: true},
				{ID: modelID, Label: "Muse Ember 1.1"},
			},
			AllowCustom: false,
			Source:      "acp",
		},
		efforts: ports.AgentModelEfforts{
			Efforts:       []string{"minimal", "low", "medium", "high", "xhigh", "max"},
			DefaultEffort: "medium",
		},
	}
	svc := agentsvc.NewWithAgentsAndDeps(
		[]agentregistry.HarnessAgent{{Harness: domain.HarnessOpenCodeV2, Agent: noBinaryAgent{}}},
		&probeLaunchCache{},
		discoverer,
	)
	if _, err := svc.Models(ctx, "opencode-v2", "", true); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ProbeModelEfforts(ctx, "opencode-v2", modelID); err != nil {
		t.Fatal(err)
	}

	m := &Manager{modelCatalog: svc, backgroundContext: ctx}
	resolve := func(effort string) (ports.AgentConfig, error) {
		return m.resolveAgentConfig(ctx, ports.SpawnConfig{
			ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessOpenCodeV2,
			RequestedMode:  domain.SessionModeChat,
			AgentConfig:    ports.AgentConfig{Model: modelID, Effort: effort},
			EffortOverride: true,
		}, domain.ProjectConfig{})
	}

	resolved, err := resolve("medium")
	if err != nil {
		t.Fatalf("launch with probed effort = %v, want accepted", err)
	}
	if resolved.Model != modelID || resolved.Effort != "medium" {
		t.Fatalf("resolved = %#v, want model %q with probed effort %q", resolved, modelID, "medium")
	}

	if _, err := resolve("ultra"); !errors.Is(err, ports.ErrUnsupportedEffort) {
		t.Fatalf("launch with unprobed effort error = %v, want ErrUnsupportedEffort", err)
	}
}
