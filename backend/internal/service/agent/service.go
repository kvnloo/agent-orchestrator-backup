package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/failuretelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

var (
	modelCatalogLoadTimeout = 30 * time.Second
	// catalogWriteAttempt, if set, is called just before a catalog save starts
	// waiting for the catalog write lock. Tests use it to observe a save that
	// is blocked behind another writer. It is atomic because background saves
	// may run while a test installs or clears it.
	catalogWriteAttempt atomic.Pointer[func(agentID, projectID string)]
	// modelEffortProbeTimeout bounds one selected-model effort probe. The probe
	// is separate from model discovery, so a timeout never affects the model list.
	modelEffortProbeTimeout = 15 * time.Second
	// modelEffortPersistTimeout bounds the best-effort cache write a probe waits
	// for after recording its result in memory; the result is already served.
	modelEffortPersistTimeout = 2 * time.Second
	// Retained for compatibility with focused tests that construct an obviously
	// old timestamp; production freshness is calendar-day based below.
	modelCatalogTrustWindow = 6 * time.Hour
	// How long a cached catalog is trusted before AO asks a cache-first client to
	// revalidate in the background. Long, because rediscovery runs an agent CLI:
	// this covers drift a fingerprint cannot see, not routine correctness.
	modelCatalogMonitorInterval = time.Minute
	modelCatalogWakeThreshold   = 3 * time.Minute
	modelCatalogMaxRetries      = 3
	modelCatalogRetryDelays     = [...]time.Duration{time.Minute, 5 * time.Minute, 15 * time.Minute}
)

// catalogNeedsRevalidation uses the machine's calendar date, not an elapsed
// duration. A catalog remains fresh through the user's local day and becomes
// due after midnight, including after timezone changes or sleep/wake.
func catalogNeedsRevalidation(lastSuccess, now time.Time) bool {
	if lastSuccess.IsZero() {
		return true
	}
	y, m, d := now.Date()
	ly, lm, ld := lastSuccess.In(now.Location()).Date()
	return y != ly || m != lm || d != ld
}

func catalogClockDiscontinuity(previous, now time.Time, previousZone string, previousOffset int) bool {
	zone, offset := now.Zone()
	return catalogNeedsRevalidation(previous, now) || now.Sub(previous) > modelCatalogWakeThreshold || zone != previousZone || offset != previousOffset || now.Before(previous)
}

type modelLoadMode uint8

const (
	modelLoadCached modelLoadMode = iota
	modelLoadRevalidate
	modelLoadRefresh
	// modelLoadSettledRetry is a revalidation a read starts for a catalog whose
	// last failure was settled (signed out): it runs although the retry budget
	// is spent, and keeps the saved catalog visible while it does.
	modelLoadSettledRetry
)

type modelCatalogCall struct {
	done       chan struct{}
	refresh    chan struct{} // closed under modelCallMu when an explicit refresh joins
	polling    bool          // an HTTP refresh returned early; guarded by modelCallMu
	catalog    ports.AgentModelCatalog
	err        error
	generation int64
	quieted    bool // the load hid a failure; set under modelCallMu, read after done
	discovered bool // the load reached Discover; read after done
	failure    *modelLoadFailure
}

// modelLoadFailure is a failed discovery, sent once the call stops accepting
// joiners so a refresh that joined late still marks it explicit.
type modelLoadFailure struct {
	harness       domain.AgentHarness
	warningCode   string
	err           error
	staleFallback bool
}

// Service owns normalized harness readiness and the unchanged model catalog.
// Consumers share coordinator checks instead of probing adapters directly.
type Service struct {
	agents    []agentregistry.HarnessAgent
	readiness *readinessCoordinator
	// savedDefaultSignIn reports the sign-in of the saved account new sessions
	// of a harness start on; handled is false when they start on this computer.
	savedDefaultSignIn func(ctx context.Context, harness domain.AgentHarness) (domain.AgentAccountIdentityCheck, bool)
	cache              ports.AgentModelCatalogCache
	discoverer         ports.AgentModelDiscoverer
	modelDiscoveryDir  string
	dataDir            string // the AO data directory local sessions launch from
	sessions           SessionUsageLookup
	resolverMu         map[string]*sync.Mutex
	// settledCatalogs holds the catalogs whose last discovery failed for a
	// reason only the user can change (signed out, no model configuration),
	// with when a read last rediscovered one. Such a failure gets no background
	// retries; a read (a picker opening) rediscovers it instead, at most once a
	// modelCatalogSettledReadFloor, so a sign-in done outside AO shows the next
	// time someone looks.
	settledMu       sync.Mutex
	settledCatalogs map[string]time.Time
	modelCallMu     sync.Mutex
	modelCalls      map[string]*modelCatalogCall
	modelGeneration map[string]int64
	modelCacheMu    sync.Mutex
	unsavedCatalogs map[string]ports.CachedAgentModelCatalog
	discoverySlots  chan struct{}
	// probedEfforts holds model effort levels learned by the on-demand effort
	// probe, keyed by agent and model, together with the discovery-input
	// fingerprint the probe ran against and when it finished. OpenCode's
	// catalog discovery advertises levels for the selected model only, so these
	// fill the gap for every other model the picker shows, and launch validation
	// reads the same catalog.
	probedEffortsMu sync.RWMutex
	probedEfforts   map[string]probedEffortEntry
	// catalogWriteMu serializes cache reads that are merged and written back, so
	// a probe merge cannot restore an older snapshot over a completed refresh.
	catalogWriteMu sync.Mutex

	savedDefaultLaunchEnv func(ctx context.Context, harness domain.AgentHarness) (map[string]string, error)

	// inputChecks tracks background credential-input checks for cached
	// catalogs, so a cache read never waits on them.
	inputCheckMu  sync.Mutex
	inputChecks   map[string]catalogInputCheck
	ctx           context.Context
	now           func() time.Time
	codexAccounts *codexAccountManager
	codexSwitches *codexAccountSwitchCoordinator
	logger        *slog.Logger
	// readinessWarm closes once the startup readiness pass finishes. Catalog
	// updates wait for it; reads of the saved catalog never do.
	readinessWarm     chan struct{}
	readinessWarmOnce sync.Once
	// modelGate adjusts every catalog read; see ModelGate.
	modelGate ModelGate
}

// ModelGate adjusts a catalog for facts that change independently of model
// discovery, such as which models the installed agent CLI is too old to use.
// It runs on every read so the durable cache stays the raw discovered list.
type ModelGate func(ctx context.Context, agentID string, catalog ports.AgentModelCatalog) ports.AgentModelCatalog

// Deps contains optional durable dependencies for the agent catalog service.
type Deps struct {
	DataDir                string
	Cache                  ports.AgentModelCatalogCache
	Discoverer             ports.AgentModelDiscoverer
	ModelDiscoveryDir      string
	Sessions               SessionUsageLookup
	Context                context.Context
	Logger                 *slog.Logger
	CodexAccountRoot       string
	CodexPendingRoot       string
	CodexSwitchStagingRoot string
	CodexGlobalHome        string
	CodexAccounts          ports.CodexAccountClientFactory
	CodexAccountSwitches   ports.CodexAccountSwitchStore
	CodexOperationGate     ports.CodexOperationGate
	// Clock overrides time.Now for deterministic account-bootstrap retry tests.
	Clock func() time.Time
	// ModelGate is applied to every catalog Models and ModelCatalog return. Optional.
	ModelGate ModelGate
}

// SessionUsageLookup provides durable session facts used to rank agent choices.
// The SQLite store satisfies this narrow read boundary.
type SessionUsageLookup interface {
	ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
}

// New returns an agent service backed by the daemon's shipped adapter registry.
func New() *Service {
	return NewWithDeps(Deps{})
}

// NewWithDeps returns the production service with in-memory readiness and a
// durable model-catalog cache.
func NewWithDeps(deps Deps) *Service {
	agents := agentregistry.Harnessed()
	svc := newService(agents, deps.Cache, deps.Discoverer)
	svc.modelDiscoveryDir = deps.ModelDiscoveryDir
	svc.dataDir = deps.DataDir
	svc.readinessWarm = make(chan struct{})
	if deps.Logger != nil {
		svc.logger = deps.Logger
	}
	svc.modelGate = deps.ModelGate
	if deps.CodexAccountRoot != "" && deps.CodexGlobalHome != "" {
		svc.codexAccounts = newCodexAccountManager(deps.Context, deps.CodexAccountRoot, deps.CodexPendingRoot, deps.CodexSwitchStagingRoot, deps.CodexGlobalHome, deps.CodexAccounts, deps.Logger, deps.CodexOperationGate)
		svc.codexAccounts.resolveBinary = func(ctx context.Context) (string, error) {
			return svc.ResolveAgentBinary(ctx, string(domain.HarnessCodex))
		}
		if deps.Clock != nil {
			svc.codexAccounts.now = deps.Clock
		}
	}
	svc.readiness = newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: agents, Factory: agentregistry.Harnessed, Context: deps.Context, Logger: deps.Logger,
		DataDir:             deps.DataDir,
		AuthenticationCheck: svc.authenticationOverride,
		// A catalog built while the agent was signed out carries that failure
		// (a rejected-credential warning or bare fallback aliases). A detected
		// login must rediscover it without anyone pressing refresh.
		OnAuthenticationRecovered: svc.InvalidateModelCatalogs,
	})
	if svc.codexAccounts != nil {
		svc.codexAccounts.onAuthenticationChanged = func() {
			svc.readiness.Invalidate(string(domain.HarnessCodex), readinessInvalidateAuthentication)
		}
	}
	if svc.codexAccounts != nil && deps.CodexAccountSwitches != nil && deps.CodexOperationGate != nil {
		svc.codexSwitches = newCodexAccountSwitchCoordinator(
			deps.Context, svc, deps.CodexAccountSwitches, deps.CodexOperationGate,
			deps.Clock, svc.PublishCodexAccounts,
		)
	}
	svc.sessions = deps.Sessions
	if deps.Context != nil {
		svc.ctx = deps.Context
	}
	if deps.Clock != nil {
		svc.now = deps.Clock
	}
	return svc
}

// NewWithAgents returns an agent service over a caller-provided adapter slice.
// It is used by focused tests.
func NewWithAgents(agents []agentregistry.HarnessAgent) *Service {
	return newService(agents, nil, nil)
}

// NewWithAgentsAndDeps is the focused-test variant of NewWithDeps over a
// caller-provided adapter slice. It lets a test seed a cache and discoverer
// without the production agent registry.
func NewWithAgentsAndDeps(agents []agentregistry.HarnessAgent, cache ports.AgentModelCatalogCache, discoverer ports.AgentModelDiscoverer) *Service {
	return newService(agents, cache, discoverer)
}

func newService(agents []agentregistry.HarnessAgent, cache ports.AgentModelCatalogCache, discoverer ports.AgentModelDiscoverer) *Service {
	resolverMu := make(map[string]*sync.Mutex, len(agents))
	for _, item := range agents {
		resolverMu[string(item.Harness)] = &sync.Mutex{}
	}
	return &Service{agents: agents, readiness: newReadinessCoordinator(readinessCoordinatorConfig{Agents: agents}), cache: cache, discoverer: discoverer, resolverMu: resolverMu, modelCalls: map[string]*modelCatalogCall{}, modelGeneration: map[string]int64{}, discoverySlots: make(chan struct{}, 2), ctx: context.Background(), now: time.Now, logger: slog.Default()}
}

// WarmModelCatalogs starts the bounded cache scheduler. Readiness is never held
// up by model discovery; at most two adapter discoveries run at once.
func (s *Service) WarmModelCatalogs(ctx context.Context) {
	if s.cache == nil || s.discoverer == nil {
		return
	}
	go func() {
		s.prefetchModelCatalogs(ctx, false)
		s.monitorModelCatalogFreshness(ctx)
	}()
}

func (s *Service) prefetchModelCatalogs(ctx context.Context, force bool) {
	scopeCache, ok := s.cache.(ports.AgentModelCatalogScopeCache)
	var records []ports.CachedAgentModelCatalog
	var err error
	if ok {
		records, err = scopeCache.ListAgentModelCatalogs(ctx)
	} else {
		for _, item := range s.agents {
			rows, listErr := s.cache.ListAgentModelCatalogsByAgent(ctx, string(item.Harness))
			if listErr != nil {
				err = listErr
				break
			}
			records = append(records, rows...)
		}
	}
	if err != nil || ctx.Err() != nil {
		return
	}
	readiness, err := s.readiness.EnsureInstallation(ctx, nil, domain.AgentReadinessPurposeDisplay)
	if err != nil {
		return
	}
	installed := make(map[string]struct{}, len(readiness))
	for _, item := range readiness {
		if item.Installation.State == domain.AgentInstallationInstalled {
			installed[item.ID] = struct{}{}
		}
	}
	// Retain the newest row for every device and credential scope and seed one
	// device job for installed adapters that have never been discovered.
	latest := make(map[string]ports.CachedAgentModelCatalog, len(records)+len(installed))
	for _, record := range records {
		// Older builds persisted per-project and Settings catalogs. They are no
		// longer read.
		if !activeModelCatalogScope(record.ProjectID) {
			continue
		}
		key := record.AgentID + "\x00" + record.ProjectID
		current, exists := latest[key]
		if !exists || record.FetchedAt.After(current.FetchedAt) {
			latest[key] = record
		}
	}
	records = records[:0]
	for agentID := range installed {
		key := agentID + "\x00"
		if _, exists := latest[key]; !exists {
			latest[key] = ports.CachedAgentModelCatalog{AgentID: agentID}
		}
	}
	for _, record := range latest {
		records = append(records, record)
	}
	sort.SliceStable(records, func(i, j int) bool {
		if records[i].ProjectID == records[j].ProjectID {
			return records[i].AgentID < records[j].AgentID
		}
		return records[i].ProjectID < records[j].ProjectID
	})
	jobs := make(chan ports.CachedAgentModelCatalog, len(records))
	for _, record := range records {
		if _, eligible := installed[record.AgentID]; !eligible {
			continue
		}
		if ctx.Err() != nil {
			return
		}
		if force || catalogNeedsRevalidation(record.LastSuccessAt, s.now()) || record.RefreshState != "idle" {
			jobs <- record
		}
	}
	close(jobs)
	var workers sync.WaitGroup
	for range cap(s.discoverySlots) {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for record := range jobs {
				if ctx.Err() != nil {
					return
				}
				_, _ = s.revalidateModels(ctx, record.AgentID, record.ProjectID)
			}
		}()
	}
	workers.Wait()
}

func (s *Service) monitorModelCatalogFreshness(ctx context.Context) {
	ticker := time.NewTicker(modelCatalogMonitorInterval)
	defer ticker.Stop()
	last := s.now()
	lastZone, lastOffset := last.Zone()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			now := s.now()
			zone, offset := now.Zone()
			if catalogClockDiscontinuity(last, now, lastZone, lastOffset) {
				s.prefetchModelCatalogs(ctx, true)
			}
			last, lastZone, lastOffset = now, zone, offset
		}
	}
}

// Models returns one normalized model catalog, stamped with when this user last
// ran each model. Catalogs are device-wide: a project ID is accepted for API
// compatibility and ignored, so every project shares one catalog per agent and
// a picker opened in a new project never waits on discovery. Only a cloud
// credential scope (credentialScopePrefix) caches separately. Cached values
// survive daemon restarts; refresh forces a new documented CLI discovery
// attempt. Discovery failures degrade to the last cached catalog or a custom
// model input.
func (s *Service) Models(ctx context.Context, agentID, scope string, refresh bool) (ports.AgentModelCatalog, error) {
	catalog, err := s.modelCatalog(ctx, agentID, scope, refresh)
	if err != nil {
		return catalog, err
	}
	return s.gateModels(ctx, agentID, scope, s.withModelUsage(ctx, agentID, catalog)), nil
}

// ProbeModelEfforts probes the reasoning levels one advertised model accepts.
// It reads the model list only for discovery inputs and is bounded by its own
// timeout so a probe failure or timeout leaves the discovered model list
// intact. A successful probe records its levels (and default level) on the
// device catalog's entry for that model, bound to the discovery inputs it ran
// against, so launch validation and later readers accept the same choices for
// those inputs; its result stays available even if the cache cannot be
// written. Probes are device-local: project IDs and cloud credential scopes
// never apply to them.
func (s *Service) ProbeModelEfforts(ctx context.Context, agentID, model string) (ports.AgentModelEfforts, error) {
	if err := ctx.Err(); err != nil {
		return ports.AgentModelEfforts{}, err
	}
	model = strings.TrimSpace(model)
	if model == "" {
		return ports.AgentModelEfforts{}, apierr.Invalid("MODEL_REQUIRED", "model is required", nil)
	}
	item, ok := s.agent(agentID)
	if !ok {
		return ports.AgentModelEfforts{}, apierr.NotFound("AGENT_NOT_FOUND", "Unknown agent adapter")
	}
	prober, ok := s.discoverer.(ports.AgentModelEffortProber)
	if !ok {
		return ports.AgentModelEfforts{}, apierr.NotImplemented("MODEL_EFFORT_PROBE_UNAVAILABLE", "Model effort probing is unavailable")
	}
	var binary string
	if resolver, ok := item.Agent.(ports.AgentBinaryResolver); ok {
		lock := s.resolverMu[agentID]
		lock.Lock()
		resolved, err := resolver.ResolveBinary(ctx)
		lock.Unlock()
		if err == nil {
			binary = resolved
		}
	}
	// Probes are device-local, so no project or cloud credential scope applies.
	request, err := s.modelDiscoveryRequest(ctx, agentID, "", binary)
	if err != nil {
		return ports.AgentModelEfforts{}, err
	}
	probeCtx, cancel := context.WithTimeout(ctx, modelEffortProbeTimeout)
	defer cancel()
	// The fingerprint identifies the discovery inputs the probe runs against,
	// not the model it selects, so read it before selecting the model.
	version := s.discoverer.CatalogFingerprint(probeCtx, request)
	request.Model = model
	// An effort probe spawns an ACP process like discovery, so it takes one of
	// the same discovery slots and never exceeds the daemon-wide limit. Release
	// the slot as soon as the probe finishes: cache persistence is bounded and
	// best-effort, and must not hold a discovery slot while SQLite is busy.
	select {
	case s.discoverySlots <- struct{}{}:
	case <-probeCtx.Done():
		return ports.AgentModelEfforts{}, apierr.InternalCause("MODEL_EFFORT_PROBE_FAILED", "Could not read the model's reasoning levels", probeCtx.Err())
	}
	efforts, probeErr := func() (ports.AgentModelEfforts, error) {
		defer func() { <-s.discoverySlots }()
		return prober.ProbeModelEfforts(probeCtx, request)
	}()
	if probeErr != nil {
		if errors.Is(probeErr, ports.ErrModelEffortProbeUnavailable) {
			return ports.AgentModelEfforts{}, apierr.NotImplemented("MODEL_EFFORT_PROBE_UNAVAILABLE", "This agent cannot probe a model's reasoning levels")
		}
		return ports.AgentModelEfforts{}, apierr.InternalCause("MODEL_EFFORT_PROBE_FAILED", "Could not read the model's reasoning levels", probeErr)
	}
	if efforts.Efforts == nil {
		efforts.Efforts = []string{}
	}
	s.rememberProbedEfforts(agentID, model, version, efforts)
	persistCtx := s.ctx
	if persistCtx == nil {
		persistCtx = context.Background()
	}
	persistCtx, cancelPersist := context.WithTimeout(persistCtx, modelEffortPersistTimeout)
	defer cancelPersist()
	s.persistProbedEfforts(persistCtx, agentID)
	return efforts, nil
}

// probedEffortEntry is one remembered probe result together with the discovery
// inputs it was measured against and when it finished.
type probedEffortEntry struct {
	efforts     ports.AgentModelEfforts
	fingerprint string
	recordedAt  time.Time
}

// rememberProbedEfforts keeps one probe result for device catalog reads. It is
// the immediate source of truth; persistProbedEfforts writes the same levels to
// the saved catalog for later daemons.
func (s *Service) rememberProbedEfforts(agentID, model, fingerprint string, efforts ports.AgentModelEfforts) {
	levels := append([]string{}, efforts.Efforts...)
	recordedAt := s.nowUTC()
	s.probedEffortsMu.Lock()
	if s.probedEfforts == nil {
		s.probedEfforts = map[string]probedEffortEntry{}
	}
	s.probedEfforts[agentID+"\x00"+model] = probedEffortEntry{
		efforts:     ports.AgentModelEfforts{Efforts: levels, DefaultEffort: efforts.DefaultEffort},
		fingerprint: fingerprint,
		recordedAt:  recordedAt,
	}
	s.probedEffortsMu.Unlock()
}

// forgetStaleProbedEfforts drops remembered levels for other discovery inputs
// once a discovery completes for fingerprint. Results recorded after that
// discovery started are kept because they may describe inputs that changed
// while it ran.
func (s *Service) forgetStaleProbedEfforts(agentID, fingerprint string, discoveryStartedAt time.Time) {
	prefix := agentID + "\x00"
	s.probedEffortsMu.Lock()
	defer s.probedEffortsMu.Unlock()
	for key, entry := range s.probedEfforts {
		if !strings.HasPrefix(key, prefix) || entry.fingerprint == fingerprint {
			continue
		}
		if entry.recordedAt.Before(discoveryStartedAt) {
			delete(s.probedEfforts, key)
		}
	}
}

// withProbedEfforts returns a catalog carrying effort levels learned by probes.
// It copies the model slice and provenance map before changing them so callers
// never mutate a cached or shared catalog.
func (s *Service) withProbedEfforts(agentID string, catalog ports.AgentModelCatalog) ports.AgentModelCatalog {
	return s.applyProbedEfforts(agentID, catalog, catalogDiscoveryFingerprint(catalog), catalogObservedAt(catalog))
}

// openCodeEffortDiscovery reports whether discovery inspects effort
// capabilities for only the selected model (OpenCode's ACP surface).
func openCodeEffortDiscovery(agentID string) bool {
	return agentID == string(domain.HarnessOpenCode) || agentID == string(domain.HarnessOpenCodeV2)
}

// discoveryEffortProvenance builds full per-model provenance for a freshly
// discovered catalog. A catalog without explicit provenance (older adapters
// and focused fakes) falls back to the adapter's discovery semantics: OpenCode
// advertises levels for the selected model only, and every other harness
// reports complete per-model capabilities.
func discoveryEffortProvenance(agentID, fingerprint string, observedAt time.Time, catalog ports.AgentModelCatalog) map[string]ports.ModelEffortProvenance {
	provenance := make(map[string]ports.ModelEffortProvenance, len(catalog.Models))
	explicit := catalog.EffortProvenance != nil
	for _, model := range catalog.Models {
		var observed bool
		switch {
		case explicit:
			observed = catalog.EffortProvenance[model.ID].Observed
		case openCodeEffortDiscovery(agentID):
			observed = len(model.Efforts) > 0
		default:
			observed = true
		}
		entry := ports.ModelEffortProvenance{Observed: observed}
		if observed {
			entry.Fingerprint = fingerprint
			entry.MeasuredAt = observedAt
		}
		provenance[model.ID] = entry
	}
	return provenance
}

// modelEffortObserved reports whether the catalog's discovery inspected this
// model's effort capabilities. Catalogs saved before provenance was recorded
// fall back to per-harness discovery semantics.
func modelEffortObserved(agentID string, catalog ports.AgentModelCatalog, model ports.AgentModelInfo) bool {
	if catalog.EffortProvenance != nil {
		return catalog.EffortProvenance[model.ID].Observed
	}
	return !openCodeEffortDiscovery(agentID) || len(model.Efforts) > 0
}

// modelEffortMeasuredAt returns when the model's current levels were measured.
// Levels observed by discovery are measured when that discovery completed;
// carried and probed levels keep their own measurement time so an older probe
// cannot override them and a newer one can.
func modelEffortMeasuredAt(catalog ports.AgentModelCatalog, model ports.AgentModelInfo, observedAt time.Time) time.Time {
	if prov, ok := catalog.EffortProvenance[model.ID]; ok {
		if !prov.MeasuredAt.IsZero() {
			return prov.MeasuredAt
		}
		if prov.Observed {
			return observedAt
		}
		return time.Time{}
	}
	if catalog.EffortProvenance == nil && len(model.Efforts) > 0 {
		return observedAt
	}
	return time.Time{}
}

// applyProbedEfforts fills in probed levels for the catalog's discovery inputs.
// A result applies to a model when it was measured against the same discovery
// inputs, or when the catalog predates the probe. Levels discovery observed
// stay authoritative (including an authoritative empty list) unless a probe
// ran after that discovery; carried levels are not authoritative and yield to
// a probe measured later than they were. Fresh probe results update the
// model's provenance with the inputs they were measured under.
func (s *Service) applyProbedEfforts(agentID string, catalog ports.AgentModelCatalog, fingerprint string, observedAt time.Time) ports.AgentModelCatalog {
	if len(catalog.Models) == 0 {
		return catalog
	}
	s.probedEffortsMu.RLock()
	defer s.probedEffortsMu.RUnlock()
	if len(s.probedEfforts) == 0 {
		return catalog
	}
	models := catalog.Models
	provenance := catalog.EffortProvenance
	modelsCopied := false
	provCopied := false
	for i := range models {
		entry, ok := s.probedEfforts[agentID+"\x00"+models[i].ID]
		if !ok {
			continue
		}
		probeIsNewer := !entry.recordedAt.IsZero() && entry.recordedAt.After(observedAt)
		sameInputs := entry.fingerprint == fingerprint
		if !sameInputs && !probeIsNewer {
			continue
		}
		if modelEffortObserved(agentID, catalog, models[i]) && !probeIsNewer {
			continue
		}
		if sameInputs {
			if measuredAt := modelEffortMeasuredAt(catalog, models[i], observedAt); !measuredAt.IsZero() && !entry.recordedAt.After(measuredAt) {
				continue
			}
		}
		// A re-probe that returns the same choices for inputs the catalog
		// already recorded adds nothing: keep the existing provenance so the
		// catalog is unchanged and re-probes do not rewrite the device row (and
		// emit model_catalog change entries for every project) on every lookup.
		if existing, ok := catalog.EffortProvenance[models[i].ID]; ok && existing.Fingerprint == entry.fingerprint &&
			models[i].DefaultEffort == entry.efforts.DefaultEffort && slices.Equal(models[i].Efforts, entry.efforts.Efforts) {
			continue
		}
		if !modelsCopied {
			models = append([]ports.AgentModelInfo(nil), catalog.Models...)
			modelsCopied = true
		}
		if !provCopied {
			provenance = maps.Clone(catalog.EffortProvenance)
			if provenance == nil {
				provenance = discoveryEffortProvenance(agentID, fingerprint, observedAt, catalog)
			}
			provCopied = true
		}
		models[i].Efforts = append([]string{}, entry.efforts.Efforts...)
		models[i].DefaultEffort = entry.efforts.DefaultEffort
		provenance[models[i].ID] = ports.ModelEffortProvenance{
			Observed:    false,
			Fingerprint: entry.fingerprint,
			MeasuredAt:  entry.recordedAt,
		}
	}
	if !modelsCopied {
		return catalog
	}
	catalog.Models = models
	catalog.EffortProvenance = provenance
	return catalog
}

// withProbedEffortsForCached applies remembered probe levels to a decoded cache
// record, which carries its fingerprint outside the catalog JSON for legacy rows.
func (s *Service) withProbedEffortsForCached(agentID string, cached decodedCatalog) ports.AgentModelCatalog {
	fingerprint := cached.BinaryVersion
	if fingerprint == "" {
		fingerprint = catalogDiscoveryFingerprint(cached.Catalog)
	}
	observedAt := catalogObservedAt(cached.Catalog)
	if observedAt.IsZero() {
		observedAt = cached.LastSuccessAt
	}
	return s.applyProbedEfforts(agentID, cached.Catalog, fingerprint, observedAt)
}

// catalogDiscoveryFingerprint returns the discovery-input fingerprint a catalog
// was produced from; legacy records only carry BinaryVersion.
func catalogDiscoveryFingerprint(catalog ports.AgentModelCatalog) string {
	if catalog.InputFingerprint != "" {
		return catalog.InputFingerprint
	}
	return catalog.BinaryVersion
}

// catalogObservedAt returns when a catalog's discovery finished.
func catalogObservedAt(catalog ports.AgentModelCatalog) time.Time {
	if catalog.LastSuccessAt != nil && !catalog.LastSuccessAt.IsZero() {
		return *catalog.LastSuccessAt
	}
	if !catalog.ValidatedAt.IsZero() {
		return catalog.ValidatedAt
	}
	return catalog.FetchedAt
}

// carrySavedModelEfforts copies effort levels measured under the new catalog's
// discovery inputs into a rediscovered catalog for models the new discovery did
// not inspect. Saved measurements include the models' levels, observed-empty
// capabilities (so their measurement time survives and an older probe cannot
// fill them), and measurements retained for these inputs from an earlier row.
// Fresh discovery observations own their model's capabilities: an authoritative
// empty list stays empty rather than being filled from saved levels, and
// carried levels are marked unobserved so a newer probe can still supersede
// them.
func carrySavedModelEfforts(
	agentID, version string,
	models []ports.AgentModelInfo,
	provenance map[string]ports.ModelEffortProvenance,
	saved ports.AgentModelCatalog,
	savedFingerprint string,
) ([]ports.AgentModelInfo, map[string]ports.ModelEffortProvenance) {
	if len(models) == 0 {
		return models, provenance
	}
	type savedMeasurement struct {
		efforts       []string
		defaultEffort string
		provenance    ports.ModelEffortProvenance
	}
	measurements := map[string]savedMeasurement{}
	consider := func(modelID, fingerprint string, efforts []string, defaultEffort string, measuredAt time.Time) {
		if modelID == "" || fingerprint == "" || fingerprint != version {
			return
		}
		if existing, exists := measurements[modelID]; exists && !measuredAt.After(existing.provenance.MeasuredAt) {
			return
		}
		measurements[modelID] = savedMeasurement{
			efforts:       append([]string{}, efforts...),
			defaultEffort: defaultEffort,
			provenance: ports.ModelEffortProvenance{
				Observed:    false,
				Fingerprint: fingerprint,
				MeasuredAt:  measuredAt,
			},
		}
	}
	savedProvenance := saved.EffortProvenance
	if savedProvenance == nil {
		savedProvenance = discoveryEffortProvenance(agentID, savedFingerprint, catalogObservedAt(saved), saved)
	}
	savedObservedAt := catalogObservedAt(saved)
	for _, model := range saved.Models {
		savedProv, hasSavedProv := savedProvenance[model.ID]
		if len(model.Efforts) == 0 && (!hasSavedProv || (savedProv.Fingerprint == "" && savedProv.MeasuredAt.IsZero())) {
			continue
		}
		fingerprint := ""
		if hasSavedProv {
			fingerprint = savedProv.Fingerprint
		}
		if fingerprint == "" {
			fingerprint = savedFingerprint
		}
		measuredAt := savedProv.MeasuredAt
		if measuredAt.IsZero() && (!hasSavedProv || savedProv.Observed) {
			measuredAt = savedObservedAt
		}
		consider(model.ID, fingerprint, model.Efforts, model.DefaultEffort, measuredAt)
	}
	for _, retained := range saved.RetainedEffortMeasurements {
		consider(retained.ModelID, retained.Fingerprint, retained.Efforts, retained.DefaultEffort, retained.MeasuredAt)
	}
	if len(measurements) == 0 {
		return models, provenance
	}
	modelsCopied := false
	provCopied := false
	for i := range models {
		if len(models[i].Efforts) > 0 || provenance[models[i].ID].Observed {
			continue
		}
		previous, ok := measurements[models[i].ID]
		if !ok {
			continue
		}
		if !modelsCopied {
			models = append([]ports.AgentModelInfo(nil), models...)
			modelsCopied = true
		}
		if !provCopied {
			provenance = maps.Clone(provenance)
			if provenance == nil {
				provenance = map[string]ports.ModelEffortProvenance{}
			}
			provCopied = true
		}
		if len(previous.efforts) > 0 {
			models[i].Efforts = previous.efforts
			models[i].DefaultEffort = previous.defaultEffort
		}
		provenance[models[i].ID] = previous.provenance
	}
	return models, provenance
}

// modelEffortMeasurementRetention bounds how long effort measurements retained
// for other discovery inputs are kept. It is long enough to carry a probed
// level across a configuration rollback while stopping repeated input changes
// from growing the catalog record without bound.
var modelEffortMeasurementRetention = 30 * 24 * time.Hour

// modelEffortMeasurementsPerModel caps the measurements retained for one model
// so rapid input churn stays bounded regardless of age.
const modelEffortMeasurementsPerModel = 8

// mergeRetainedEffortMeasurements keeps effort measurements saved for other
// discovery inputs across a device catalog write. A refresh under one input
// set must not drop a probe result measured under another: the current row and
// the catalog being saved may hold measurements the saved model data does not
// replace. Those are retained (newest per model and fingerprint, bounded by
// modelEffortMeasurementRetention) in the record metadata so a later
// rediscovery under their inputs can carry them. A measurement is dropped only
// when the saved catalog carries that model's measurement for the same inputs
// or a newer authoritative observation of the model supersedes it; a failed
// discovery that saves no model entry keeps matching-input evidence for the
// next retry. It returns an error when the current row cannot be read, so the
// write never replaces measurements it could not merge. Caller holds
// catalogWriteMu.
func (s *Service) mergeRetainedEffortMeasurements(ctx context.Context, catalog ports.AgentModelCatalog) (ports.AgentModelCatalog, error) {
	if s.cache == nil {
		return catalog, nil
	}
	current, hasCurrent, err := s.cache.GetAgentModelCatalog(ctx, catalog.AgentID, "")
	if err != nil {
		return catalog, errors.Errorf("read current model catalog for %s: %w", catalog.AgentID, err)
	}
	now := s.nowUTC()
	retained := map[string]ports.ModelEffortMeasurement{}
	savedModels := make(map[string]struct{}, len(catalog.Models))
	for _, model := range catalog.Models {
		savedModels[model.ID] = struct{}{}
	}
	// supersededByCatalog reports whether the catalog being saved includes this
	// model with its measurement for the same inputs, or with a newer
	// authoritative observation that supersedes it. A catalog without the model
	// (a failed discovery's empty fallback) replaces nothing, so the saved
	// measurement stays available to the next retry.
	supersededByCatalog := func(measurement ports.ModelEffortMeasurement) bool {
		if _, ok := savedModels[measurement.ModelID]; !ok {
			return false
		}
		prov, ok := catalog.EffortProvenance[measurement.ModelID]
		if !ok {
			return false
		}
		if prov.Fingerprint == measurement.Fingerprint {
			return true
		}
		return prov.Observed && prov.MeasuredAt.After(measurement.MeasuredAt)
	}
	consider := func(measurement ports.ModelEffortMeasurement) {
		if measurement.ModelID == "" || measurement.Fingerprint == "" || supersededByCatalog(measurement) {
			return
		}
		if !measurement.MeasuredAt.IsZero() && now.Sub(measurement.MeasuredAt) > modelEffortMeasurementRetention {
			return
		}
		key := measurement.ModelID + "\x00" + measurement.Fingerprint
		if existing, exists := retained[key]; exists && !measurement.MeasuredAt.After(existing.MeasuredAt) {
			return
		}
		measurement.Efforts = append([]string{}, measurement.Efforts...)
		retained[key] = measurement
	}
	collectProvenance := func(source ports.AgentModelCatalog, provenance map[string]ports.ModelEffortProvenance) {
		if len(provenance) == 0 {
			return
		}
		for _, model := range source.Models {
			prov, ok := provenance[model.ID]
			if !ok || prov.Fingerprint == "" {
				continue
			}
			consider(ports.ModelEffortMeasurement{
				ModelID:       model.ID,
				Fingerprint:   prov.Fingerprint,
				Efforts:       model.Efforts,
				DefaultEffort: model.DefaultEffort,
				MeasuredAt:    prov.MeasuredAt,
			})
		}
	}
	for _, measurement := range catalog.RetainedEffortMeasurements {
		consider(measurement)
	}
	collectProvenance(catalog, catalog.EffortProvenance)
	if hasCurrent {
		currentProvenance, currentRetained := effortStateFromMetadata(current.MetadataJSON)
		for _, measurement := range currentRetained {
			consider(measurement)
		}
		if len(currentProvenance) > 0 {
			var currentCatalog ports.AgentModelCatalog
			if json.Unmarshal([]byte(current.CatalogJSON), &currentCatalog) == nil {
				collectProvenance(currentCatalog, currentProvenance)
			}
		}
	}
	if len(retained) == 0 {
		catalog.RetainedEffortMeasurements = nil
		return catalog, nil
	}
	byModel := map[string][]ports.ModelEffortMeasurement{}
	for _, measurement := range retained {
		byModel[measurement.ModelID] = append(byModel[measurement.ModelID], measurement)
	}
	merged := make([]ports.ModelEffortMeasurement, 0, len(retained))
	for _, measurements := range byModel {
		slices.SortFunc(measurements, func(a, b ports.ModelEffortMeasurement) int {
			switch {
			case a.MeasuredAt.After(b.MeasuredAt):
				return -1
			case a.MeasuredAt.Before(b.MeasuredAt):
				return 1
			default:
				return strings.Compare(a.Fingerprint, b.Fingerprint)
			}
		})
		if len(measurements) > modelEffortMeasurementsPerModel {
			measurements = measurements[:modelEffortMeasurementsPerModel]
		}
		merged = append(merged, measurements...)
	}
	slices.SortFunc(merged, func(a, b ports.ModelEffortMeasurement) int {
		if byID := strings.Compare(a.ModelID, b.ModelID); byID != 0 {
			return byID
		}
		return strings.Compare(a.Fingerprint, b.Fingerprint)
	})
	catalog.RetainedEffortMeasurements = merged
	return catalog, nil
}

// effortProvenanceEqual compares two provenance maps by value; time.Time is
// compared by instant so JSON round-trips do not look changed.
func effortProvenanceEqual(a, b map[string]ports.ModelEffortProvenance) bool {
	if len(a) != len(b) {
		return false
	}
	for id, left := range a {
		right, ok := b[id]
		if !ok || left.Observed != right.Observed || left.Fingerprint != right.Fingerprint || !left.MeasuredAt.Equal(right.MeasuredAt) {
			return false
		}
	}
	return true
}

// catalogEffortsDiffer reports whether two catalogs carry different effort
// levels, defaults, or effort provenance.
func catalogEffortsDiffer(a, b ports.AgentModelCatalog) bool {
	return modelEffortsDiffer(a.Models, b.Models) || !effortProvenanceEqual(a.EffortProvenance, b.EffortProvenance)
}

// persistProbedEfforts merges probed levels into the saved device catalog. It
// holds the catalog write lock across its read-merge-write so a concurrent
// refresh snapshot cannot be overwritten with an older catalog, keeps the
// record's existing generation so an in-flight rediscovery is never blocked,
// and verifies the write, retrying from the current record if the cache did not
// take it. Failures only cost persistence: the in-memory overlay still serves
// reads and discovery saves apply it to their discovered catalog.
func (s *Service) persistProbedEfforts(ctx context.Context, agentID string) {
	if s.cache == nil || !s.lockCatalogWrite(ctx) {
		return
	}
	defer s.catalogWriteMu.Unlock()
	for range 3 {
		if ctx.Err() != nil {
			return
		}
		cached, ok, err := s.cachedCatalog(ctx, agentID, "")
		if err != nil || !ok {
			return
		}
		updated := s.withProbedEffortsForCached(agentID, cached)
		if !catalogEffortsDiffer(cached.Catalog, updated) {
			return
		}
		if err := s.saveCatalogLocked(ctx, "", updated, cached.Generation, cached.RetryCount); err != nil {
			if s.logger != nil {
				s.logger.Warn("could not save probed model effort levels", "agent", agentID, "error", err)
			}
			return
		}
		stored, ok, err := s.cachedCatalog(ctx, agentID, "")
		if err == nil && ok && !catalogEffortsDiffer(updated, stored.Catalog) {
			return
		}
	}
}

// nowUTC reads the service clock in UTC, defaulting to time.Now for a
// zero-value Service in focused tests.
func (s *Service) nowUTC() time.Time {
	if s.now != nil {
		return s.now().UTC()
	}
	return time.Now().UTC()
}

// lockCatalogWrite acquires catalogWriteMu, giving up when ctx ends so a cache
// write stuck behind SQLite contention cannot hold a request indefinitely.
func (s *Service) lockCatalogWrite(ctx context.Context) bool {
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		if s.catalogWriteMu.TryLock() {
			return true
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(time.Millisecond):
		}
	}
}

// modelEffortsDiffer reports whether two model lists carry different effort
// levels or default levels. Model order and identity are compared too so a
// concurrent catalog swap is not mistaken for a successful write.
func modelEffortsDiffer(a, b []ports.AgentModelInfo) bool {
	if len(a) != len(b) {
		return true
	}
	for i := range a {
		if a[i].ID != b[i].ID || a[i].DefaultEffort != b[i].DefaultEffort || !slices.Equal(a[i].Efforts, b[i].Efforts) {
			return true
		}
	}
	return false
}

// ModelCatalog returns the persisted catalog without session-history enrichment.
// Settings reads the same harness-reported catalog as task pickers; recency
// belongs to task pickers. Cached reads never wait for CLI discovery or input
// checks, which run in the background. A scope with no persisted catalog still
// needs its first discovery.
func (s *Service) ModelCatalog(ctx context.Context, agentID, projectID string, refresh bool) (ports.AgentModelCatalog, error) {
	catalog, err := s.modelCatalog(ctx, agentID, projectID, refresh)
	if err != nil {
		return catalog, err
	}
	return s.gateModels(ctx, agentID, projectID, catalog), nil
}

// RefreshModels serves the HTTP refresh operation. OpenCode 2 may still be
// migrating its data store after one REST request's deadline, so return a
// refreshing catalog after the first-load wait and let picker polling observe
// completion. Models and ModelCatalog retain their synchronous refresh contract
// for internal callers that need the completed discovery.
func (s *Service) RefreshModels(ctx context.Context, agentID, scope string, catalogOnly, revalidate bool) (ports.AgentModelCatalog, error) {
	if agentID != string(domain.HarnessOpenCodeV2) {
		if catalogOnly {
			return s.ModelCatalog(ctx, agentID, scope, true)
		}
		if revalidate {
			return s.RevalidateModels(ctx, agentID, scope)
		}
		return s.Models(ctx, agentID, scope, true)
	}
	if err := ctx.Err(); err != nil {
		return ports.AgentModelCatalog{}, err
	}
	if _, ok := s.agent(agentID); !ok {
		return ports.AgentModelCatalog{}, apierr.NotFound("AGENT_NOT_FOUND", "Unknown agent adapter")
	}
	if s.discoverer == nil {
		return ports.AgentModelCatalog{}, apierr.Internal("MODEL_DISCOVERY_UNAVAILABLE", "Model discovery is unavailable")
	}
	projectID := modelCatalogScope(scope)
	mode := modelLoadRefresh
	if revalidate && !catalogOnly {
		mode = modelLoadRevalidate
	}
	waitCtx, cancel := context.WithTimeout(ctx, modelCatalogFirstLoadWait)
	defer cancel()
	catalog, err := s.coalesceModelLoad(waitCtx, agentID, projectID, mode)
	if err != nil {
		if !errors.Is(waitCtx.Err(), context.DeadlineExceeded) || ctx.Err() != nil {
			return ports.AgentModelCatalog{}, err
		}
		s.modelCallMu.Lock()
		if call := s.modelCalls[agentID+"\x00"+projectID]; call != nil {
			call.polling = true
		}
		s.modelCallMu.Unlock()
		cached, ok, cacheErr := s.cachedCatalog(ctx, agentID, projectID)
		if cacheErr != nil {
			return ports.AgentModelCatalog{}, cacheErr
		}
		policy := s.discoverer.Manual(agentID)
		catalog = policy
		if ok {
			catalog = applyCustomModelEntryPolicy(cached.Catalog, policy)
		}
		catalog.RefreshState = "refreshing"
		catalog.RefreshError = ""
		catalog.RetryAt = nil
	}
	if !catalogOnly {
		catalog = s.withModelUsage(ctx, agentID, catalog)
	}
	return s.gateModels(ctx, agentID, projectID, catalog), nil
}

// gateModels applies the catalog gate and, for the device catalog only,
// overlays probe results. Credential-scoped catalogs carry their own provider
// capabilities and must never inherit device probe levels.
func (s *Service) gateModels(ctx context.Context, agentID, scope string, catalog ports.AgentModelCatalog) ports.AgentModelCatalog {
	if s.modelGate != nil {
		catalog = s.modelGate(ctx, agentID, catalog)
	}
	if modelCatalogScope(scope) != "" {
		return catalog
	}
	return s.withProbedEfforts(agentID, catalog)
}

func (s *Service) modelCatalog(ctx context.Context, agentID, scope string, refresh bool) (ports.AgentModelCatalog, error) {
	if s.discoverer == nil {
		return ports.AgentModelCatalog{}, apierr.Internal("MODEL_DISCOVERY_UNAVAILABLE", "Model discovery is unavailable")
	}
	projectID := modelCatalogScope(scope)
	if !refresh {
		if _, ok := s.agent(agentID); !ok {
			return ports.AgentModelCatalog{}, apierr.NotFound("AGENT_NOT_FOUND", "Unknown agent adapter")
		}
		// Read the in-flight fact before the saved catalog: completion between
		// these reads must not publish an older idle snapshot and stop polling.
		s.modelCallMu.Lock()
		call := s.modelCalls[agentID+"\x00"+projectID]
		pendingRefresh := call != nil && call.polling
		s.modelCallMu.Unlock()
		cached, ok, err := s.cachedCatalog(ctx, agentID, projectID)
		if err != nil {
			return ports.AgentModelCatalog{}, err
		}
		if ok {
			// Claude provider model IDs are credential-scoped. The cache is served
			// at once and its local discovery inputs are checked in the background;
			// while that runs the catalog reports itself refreshing, so open views
			// re-read it and pick up the rediscovered catalog when inputs changed.
			inputsChecking := agentID == "claude-code" && s.checkCatalogInputsInBackground(agentID, projectID, cached.BinaryVersion)
			cached.Catalog = applyCustomModelEntryPolicy(cached.Catalog, s.discoverer.Manual(agentID))
			if pendingRefresh {
				cached.Catalog.RefreshState = "refreshing"
				cached.Catalog.RefreshError = ""
				cached.Catalog.RetryAt = nil
			}
			due := catalogNeedsRevalidation(catalogLastSuccess(cached.Catalog), s.now())
			needsRecovery := cached.RefreshState == "refreshing"
			retriesExhausted := modelCatalogRetriesExhausted(cached)
			cached.Catalog.RefreshRecommended = !retriesExhausted && (due || needsRecovery || cached.RefreshState == "error" || cached.RefreshState == "queued")
			if !retriesExhausted && (due || needsRecovery) && (cached.RetryAt.IsZero() || !s.now().Before(cached.RetryAt)) {
				go func() { _, _ = s.revalidateModels(s.ctx, agentID, projectID) }()
			} else if retriesExhausted && call == nil && s.claimSettledRediscovery(agentID, projectID, storedFailureIsSettled(cached.Catalog)) {
				go func() { _, _ = s.coalesceModelLoad(s.ctx, agentID, projectID, modelLoadSettledRetry) }()
				// Open views re-read a refreshing catalog, so they pick up the result.
				if cached.Catalog.RefreshState == "" || cached.Catalog.RefreshState == "error" {
					cached.Catalog.RefreshState = "refreshing"
				}
			} else if retriesExhausted {
				// A rediscovery another read started may still be running; keep
				// reporting it so open views poll until its result is saved. The
				// snapshot taken before the saved catalog was read decides, so a
				// run that ends between the two reads is not missed.
				if call != nil && (cached.Catalog.RefreshState == "" || cached.Catalog.RefreshState == "error") {
					cached.Catalog.RefreshState = "refreshing"
				}
				go s.revalidateChangedInputs(agentID, projectID, cached.BinaryVersion)
			} else if !due && agentID != "claude-code" {
				time.AfterFunc(10*time.Millisecond, func() {
					s.revalidateChangedInputs(agentID, projectID, cached.BinaryVersion)
				})
			}
			if inputsChecking && cached.Catalog.RefreshState == "" {
				cached.Catalog.RefreshState = "refreshing"
			}
			return cached.Catalog, nil
		}
		return s.firstModelCatalog(ctx, agentID, projectID)
	}
	return s.coalesceModelLoad(ctx, agentID, projectID, modelLoadRefresh)
}

// modelUpdateReadinessWait bounds how long a background catalog update waits for the
// startup readiness pass, so a daemon that never warms readiness still updates.
var modelUpdateReadinessWait = 30 * time.Second

// waitForStartupReadiness holds a background load until the startup readiness pass
// finishes, at most modelUpdateReadinessWait. Reads of the saved catalog never
// come here, so the UI lists models without waiting on readiness. It runs
// before the discovery slot and timeout, which keep their full budget. An
// explicit refresh bypasses the wait, including when it joins a background load.
func (s *Service) waitForStartupReadiness(ctx context.Context, refresh <-chan struct{}) {
	if s.readinessWarm == nil {
		return
	}
	timer := time.NewTimer(modelUpdateReadinessWait)
	defer timer.Stop()
	select {
	case <-s.readinessWarm:
	case <-refresh:
	case <-timer.C:
	case <-ctx.Done():
	}
}

// readyForModelUpdate reports whether readiness lets a catalog update discover
// the agent. Only a fresh not-installed observation skips the update; an
// unknown installation still discovers, and sign-in is left to discovery, which
// keeps the saved catalog while an agent is signed out.
func (s *Service) readyForModelUpdate(agentID string) bool {
	if s.readiness == nil {
		return true
	}
	for _, snapshot := range s.readiness.Snapshot() {
		if snapshot.ID == agentID {
			return snapshot.Installation.State != domain.AgentInstallationNotInstalled || snapshot.Installation.Freshness != domain.AgentReadinessFresh
		}
	}
	return true
}

// modelCatalogFirstLoadWait bounds how long a read with no persisted catalog
// waits for its first discovery. Fast adapters answer within it; a slower one
// returns its capability fallback at once while discovery finishes.
var modelCatalogFirstLoadWait = 500 * time.Millisecond

// firstModelCatalog serves a scope that has never been discovered without
// blocking the picker. Discovery runs on the service context, so it completes
// and persists even after the request returns; the placeholder reports itself
// refreshing, so open views re-read and pick up the discovered catalog.
func (s *Service) firstModelCatalog(ctx context.Context, agentID, scope string) (ports.AgentModelCatalog, error) {
	type result struct {
		catalog ports.AgentModelCatalog
		err     error
	}
	done := make(chan result, 1)
	go func() {
		catalog, err := s.coalesceModelLoad(s.ctx, agentID, scope, modelLoadCached)
		done <- result{catalog: catalog, err: err}
	}()
	timer := time.NewTimer(modelCatalogFirstLoadWait)
	defer timer.Stop()
	select {
	case first := <-done:
		return first.catalog, first.err
	case <-ctx.Done():
		return ports.AgentModelCatalog{}, ctx.Err()
	case <-timer.C:
	}
	placeholder := s.discoverer.Manual(agentID)
	placeholder.RefreshState = "refreshing"
	return placeholder, nil
}

// catalogInputCheckTTL is how long a matching input check stands for a cached
// catalog. Logins and logouts invalidate catalogs directly, so this only bounds
// how long an out-of-band credential change goes unnoticed.
const catalogInputCheckTTL = 2 * time.Minute

type catalogInputCheck struct {
	running     bool
	checkedAt   time.Time
	fingerprint string
}

// checkCatalogInputsInBackground starts, at most once at a time and once per
// catalogInputCheckTTL, a check of whether a cached catalog's discovery inputs
// changed, rediscovering the catalog when they did. It reports whether a check
// is in flight.
func (s *Service) checkCatalogInputsInBackground(agentID, projectID, fingerprint string) bool {
	key := agentID + "\x00" + projectID
	s.inputCheckMu.Lock()
	if s.inputChecks == nil {
		s.inputChecks = make(map[string]catalogInputCheck)
	}
	check := s.inputChecks[key]
	if check.running {
		s.inputCheckMu.Unlock()
		return true
	}
	if check.fingerprint == fingerprint && !check.checkedAt.IsZero() && s.now().Sub(check.checkedAt) < catalogInputCheckTTL {
		s.inputCheckMu.Unlock()
		return false
	}
	s.inputChecks[key] = catalogInputCheck{running: true}
	s.inputCheckMu.Unlock()
	go func() {
		current := fingerprint
		if s.ctx.Err() == nil && s.modelCatalogInputsChanged(s.ctx, agentID, projectID, fingerprint) {
			_, _ = s.revalidateModels(s.ctx, agentID, projectID)
			if cached, ok, err := s.cachedCatalog(s.ctx, agentID, projectID); err == nil && ok {
				current = cached.BinaryVersion
			}
		}
		s.inputCheckMu.Lock()
		s.inputChecks[key] = catalogInputCheck{checkedAt: s.now(), fingerprint: current}
		s.inputCheckMu.Unlock()
	}()
	return true
}

func (s *Service) revalidateChangedInputs(agentID, projectID, cachedFingerprint string) {
	if s.ctx.Err() != nil {
		return
	}
	if s.modelCatalogInputsChanged(s.ctx, agentID, projectID, cachedFingerprint) {
		_, _ = s.revalidateModels(s.ctx, agentID, projectID)
	}
}

func (s *Service) modelCatalogInputsChanged(ctx context.Context, agentID, projectID, cachedFingerprint string) bool {
	item, ok := s.agent(agentID)
	if !ok {
		return false
	}
	var binary string
	if resolver, ok := item.Agent.(ports.AgentBinaryResolver); ok {
		lock := s.resolverMu[agentID]
		lock.Lock()
		resolved, err := resolver.ResolveBinary(ctx)
		lock.Unlock()
		if err != nil {
			return false
		}
		binary = resolved
	}
	request, err := s.modelDiscoveryRequest(ctx, agentID, projectID, binary)
	if err != nil {
		return false
	}
	return s.discoverer.CatalogFingerprint(ctx, request) != cachedFingerprint
}

// credentialScopePrefix marks a model-catalog scope that is not a project but a
// cloud credential kind. A cloud session has no local project, yet its picker
// must show the models the pushed credential can run; encoding the credential
// type into the scope caches each provider's catalog separately with no schema
// change. '@' and ':' cannot appear in a real project ID (projectIDPattern), so
// the project and credential namespaces never collide.
const credentialScopePrefix = "@cred:"

// credentialTypeFromScope returns the credential type a scope carries, if any.
func credentialTypeFromScope(scope string) (string, bool) {
	rest, ok := strings.CutPrefix(scope, credentialScopePrefix)
	if !ok || strings.TrimSpace(rest) == "" {
		return "", false
	}
	return rest, true
}

// modelCatalogScope maps a caller's scope to the cache scope. A credential scope
// has no backing project and caches under its own key; anything else, including
// a project ID, is the single device scope.
func modelCatalogScope(scope string) string {
	if _, ok := credentialTypeFromScope(scope); ok {
		return scope
	}
	return ""
}

// activeModelCatalogScope reports whether a persisted scope is still read: the
// device scope or a credential scope. Older builds also wrote per-project rows.
func activeModelCatalogScope(scope string) bool {
	return modelCatalogScope(scope) == scope
}

func (s *Service) modelDiscoveryRequest(ctx context.Context, agentID, projectID, binary string) (ports.AgentModelDiscoveryRequest, error) {
	request := ports.AgentModelDiscoveryRequest{AgentID: agentID, Binary: binary}
	// Credential-scoped discovery reflects a cloud session's pushed credential,
	// not a local project: leave WorkingDir/Env empty and let the adapter unlock
	// that provider's models from the credential type alone.
	if credentialType, ok := credentialTypeFromScope(projectID); ok {
		request.CredentialType = credentialType
		return request, nil
	}
	if (agentID == string(domain.HarnessClaudeCode) || agentID == string(domain.HarnessAgy)) && s.savedDefaultLaunchEnv != nil {
		var err error
		request.Env, err = s.savedDefaultLaunchEnv(ctx, domain.AgentHarness(agentID))
		if err != nil {
			return ports.AgentModelDiscoveryRequest{}, err
		}
	}
	if len(request.Env) == 0 {
		request.Env = s.runtimeCredentialEnv(ctx, agentID)
	}
	endpointEnv, err := s.customEndpointEnv(agentID)
	if err != nil {
		return ports.AgentModelDiscoveryRequest{}, err
	}
	if len(endpointEnv) > 0 {
		// Sessions of a harness on a custom endpoint send its base URL and key,
		// not the account's sign-in, so its catalog must come from that endpoint.
		// The endpoint goes on last, as it does at launch: its blank entries hide
		// a competing login the adapter would otherwise list models for.
		env := make(map[string]string, len(request.Env)+len(endpointEnv))
		for key, value := range request.Env {
			env[key] = value
		}
		for key, value := range endpointEnv {
			env[key] = value
		}
		request.Env = env
	}
	return s.globalModelDiscoveryRequest(request)
}

// customEndpointEnv is the saved custom endpoint env sessions of agentID get.
// An endpoint that cannot be used fails discovery, which keeps the cached
// catalog, instead of listing the models of a login no session will use.
func (s *Service) customEndpointEnv(agentID string) (map[string]string, error) {
	if s.dataDir == "" {
		return nil, nil
	}
	env, err := harnessendpoint.ForDataDir(s.dataDir).Env(agentID)
	if err != nil {
		return nil, errors.Errorf("load custom endpoint for %s: %w", agentID, err)
	}
	return env, nil
}

// runtimeCredentialEnv is the credential AO adds to agentID's local sessions
// (a Claude setup token saved through AO's login menu), so the catalog lists
// the models those sessions can run even with no native login on the computer.
func (s *Service) runtimeCredentialEnv(ctx context.Context, agentID string) map[string]string {
	if s.dataDir == "" {
		return nil
	}
	item, ok := s.agent(agentID)
	if !ok {
		return nil
	}
	source, ok := item.Agent.(ports.AgentRuntimeCredentialEnv)
	if !ok {
		return nil
	}
	// Keys AO holds back from this harness's sessions stay out of the
	// discovery its sessions' models come from, and the credential is chosen
	// with them held back, as for a session.
	return source.RuntimeCredentialEnv(s.dataDir, providerkeys.HoldBack(ctx, nil, s.dataDir, agentID))
}

func (s *Service) globalModelDiscoveryRequest(request ports.AgentModelDiscoveryRequest) (ports.AgentModelDiscoveryRequest, error) {
	if s.modelDiscoveryDir == "" {
		return request, nil
	}
	if !filepath.IsAbs(s.modelDiscoveryDir) {
		return ports.AgentModelDiscoveryRequest{}, errors.Errorf("model discovery directory must be absolute: %s", s.modelDiscoveryDir)
	}
	if err := os.MkdirAll(s.modelDiscoveryDir, 0o700); err != nil {
		return ports.AgentModelDiscoveryRequest{}, errors.Errorf("create model discovery directory: %w", err)
	}
	request.WorkingDir = s.modelDiscoveryDir
	return request, nil
}

// RevalidateModels rediscovers a cache-first catalog after the normal read path
// marks it old enough to refresh in the background.
func (s *Service) RevalidateModels(ctx context.Context, agentID, scope string) (ports.AgentModelCatalog, error) {
	catalog, err := s.revalidateModels(ctx, agentID, scope)
	if err != nil {
		return catalog, err
	}
	// Pickers replace their catalog with this response, so it is gated like a
	// read; the durable cache stays the raw discovered list.
	return s.gateModels(ctx, agentID, scope, s.withModelUsage(ctx, agentID, catalog)), nil
}

// revalidateModels is the unstamped variant for background callers that discard
// the catalog and should not pay for a session-history scan.
func (s *Service) revalidateModels(ctx context.Context, agentID, scope string) (ports.AgentModelCatalog, error) {
	return s.coalesceModelLoad(ctx, agentID, modelCatalogScope(scope), modelLoadRevalidate)
}

// InvalidateModelCatalogs marks existing scopes due and schedules cache-first
// revalidation. The last successful choices remain visible throughout.
func (s *Service) InvalidateModelCatalogs(agentID string) {
	if s.cache == nil {
		return
	}
	go func() {
		records, err := s.cache.ListAgentModelCatalogsByAgent(s.ctx, agentID)
		if err != nil {
			return
		}
		for _, record := range records {
			if !activeModelCatalogScope(record.ProjectID) {
				continue
			}
			if s.ctx.Err() != nil {
				return
			}
			cached, ok, err := s.cachedCatalog(s.ctx, agentID, record.ProjectID)
			if err == nil && ok {
				s.requeueCatalog(record.ProjectID, cached.Catalog)
			} else {
				var catalog ports.AgentModelCatalog
				if json.Unmarshal([]byte(record.CatalogJSON), &catalog) == nil {
					if catalog.Models == nil {
						catalog.Models = []ports.AgentModelInfo{}
					}
					// Effort provenance and retained measurements live in the
					// record metadata, not CatalogJSON; restore them so requeueing
					// does not erase them from the row it rewrites.
					catalog.EffortProvenance, catalog.RetainedEffortMeasurements = effortStateFromMetadata(record.MetadataJSON)
					s.requeueCatalog(record.ProjectID, catalog)
				}
			}
			_, _ = s.revalidateModels(s.ctx, agentID, record.ProjectID)
		}
	}()
}

// requeueCatalog marks a cached scope due and drops its retry backoff, so the
// next revalidation runs discovery. The last successful choices remain visible.
func (s *Service) requeueCatalog(projectID string, catalog ports.AgentModelCatalog) {
	catalog.RefreshRecommended = true
	catalog.RefreshState = "queued"
	catalog.RefreshError = ""
	// The warning described the inputs being invalidated (for example a
	// rejected login). Clear it so clients stop showing it while the new
	// discovery runs; a repeat failure restores it.
	catalog.Warning = ""
	catalog.WarningCode = ""
	catalog.LastSuccessAt = nil
	catalog.RetryAt = nil
	_ = s.saveCatalog(s.ctx, projectID, catalog, time.Now().UTC().UnixNano(), 0)
}

// modelCatalogLoadBudget returns the wall-clock budget for one discovery run.
// OpenCode 2's first-use migration is a one-time, potentially large copy of the
// user's pre-isolation data store, so it gets readiness's migration budget
// instead of the CLI discovery timeout. Without this, model discovery aborted
// the copy at 30s, discarded the staging directory, and reported an empty
// catalog on every refresh.
func modelCatalogLoadBudget(agentID string) time.Duration {
	if agentID == string(domain.HarnessOpenCodeV2) {
		return opencodeV2MigrationTimeout + modelCatalogLoadTimeout
	}
	return modelCatalogLoadTimeout
}

func (s *Service) coalesceModelLoad(
	ctx context.Context,
	agentID, projectID string,
	mode modelLoadMode,
) (ports.AgentModelCatalog, error) {
	key := agentID + "\x00" + projectID
	s.modelCallMu.Lock()
	if active := s.modelCalls[key]; active != nil {
		if mode == modelLoadRefresh {
			select {
			case <-active.refresh:
			default:
				close(active.refresh)
			}
		}
		s.modelCallMu.Unlock()
		select {
		case <-active.done:
			return active.catalog, active.err
		case <-ctx.Done():
			return ports.AgentModelCatalog{}, ctx.Err()
		}
	}
	call := &modelCatalogCall{done: make(chan struct{}), refresh: make(chan struct{}), generation: s.nextModelGeneration(key)}
	if mode == modelLoadRefresh {
		close(call.refresh)
	}
	s.modelCalls[key] = call
	s.modelCallMu.Unlock()

	baseCtx := s.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	go func() {
		// Wait for readiness before taking a discovery slot or starting the
		// discovery timeout, so a slow startup neither holds slots nor eats into
		// the discovery's own budget. An explicit refresh also wakes an existing
		// background load so spawn validation does not wait on startup readiness.
		s.waitForStartupReadiness(baseCtx, call.refresh)
		slotHeld := false
		select {
		case s.discoverySlots <- struct{}{}:
			slotHeld = true
		case <-baseCtx.Done():
			call.err = baseCtx.Err()
			s.modelCallMu.Lock()
			delete(s.modelCalls, key)
			close(call.done)
			s.modelCallMu.Unlock()
			return
		}
		// Release the slot before signaling completion so a returned Models
		// call no longer accounts for a discovery slot.
		releaseSlot := func() {
			if slotHeld {
				slotHeld = false
				<-s.discoverySlots
			}
		}
		defer releaseSlot()
		select {
		case <-call.refresh:
			mode = modelLoadRefresh
		default:
		}
		// Decided under modelCallMu so a refresh joining at any point is honored.
		allowQuiet := func() bool {
			s.modelCallMu.Lock()
			defer s.modelCallMu.Unlock()
			select {
			case <-call.refresh:
				return false
			default:
			}
			call.quieted = true
			return true
		}
		discovering := func() { call.discovered = true }
		noteFailure := func(failure modelLoadFailure) { call.failure = &failure }
		for {
			loadCtx, cancel := context.WithTimeout(baseCtx, modelCatalogLoadBudget(agentID))
			call.failure = nil
			call.catalog, call.err = s.loadModels(loadCtx, agentID, projectID, mode, call.generation, allowQuiet, discovering, noteFailure)
			cancel()
			s.modelCallMu.Lock()
			// Serve a joined refresh this pass skipped here, independent of its waiter.
			if mode != modelLoadRefresh && channelClosed(call.refresh) && (!call.discovered || call.quieted) {
				mode = modelLoadRefresh
				call.generation = s.nextModelGeneration(key)
				call.discovered, call.quieted = false, false
				s.modelCallMu.Unlock()
				continue
			}
			failure, explicit := call.failure, mode == modelLoadRefresh || channelClosed(call.refresh)
			delete(s.modelCalls, key)
			releaseSlot()
			close(call.done)
			s.modelCallMu.Unlock()
			if failure != nil {
				failuretelemetry.Models(failure.harness, failure.warningCode, failure.err, failure.staleFallback, explicit)
			}
			return
		}
	}()

	select {
	case <-call.done:
		return call.catalog, call.err
	case <-ctx.Done():
		return ports.AgentModelCatalog{}, ctx.Err()
	}
}

// nextModelGeneration returns a new cache-write generation for key; hold modelCallMu.
func (s *Service) nextModelGeneration(key string) int64 {
	wallGeneration := time.Now().UTC().UnixNano()
	if s.modelGeneration[key] < wallGeneration {
		s.modelGeneration[key] = wallGeneration
	} else {
		s.modelGeneration[key]++
	}
	return s.modelGeneration[key]
}

func channelClosed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

// allowQuiet reports whether a failure may be stored without its text; nil allows it.
// discovering, if set, is called just before Discover runs.
func (s *Service) loadModels(ctx context.Context, agentID, projectID string, mode modelLoadMode, generation int64, allowQuiet func() bool, discovering func(), noteFailure func(modelLoadFailure)) (ports.AgentModelCatalog, error) {
	if err := ctx.Err(); err != nil {
		return ports.AgentModelCatalog{}, err
	}
	item, ok := s.agent(agentID)
	if !ok {
		return ports.AgentModelCatalog{}, apierr.NotFound("AGENT_NOT_FOUND", "Unknown agent adapter")
	}
	if s.discoverer == nil {
		return ports.AgentModelCatalog{}, apierr.Internal("MODEL_DISCOVERY_UNAVAILABLE", "Model discovery is unavailable")
	}
	cached, hasCached, err := s.cachedCatalog(ctx, agentID, projectID)
	if err != nil {
		return ports.AgentModelCatalog{}, err
	}
	cached.ProjectID = projectID
	policy := s.discoverer.Manual(agentID)
	if hasCached {
		cached.Catalog = applyCustomModelEntryPolicy(cached.Catalog, policy)
		if projectID == "" {
			cached.Catalog = s.withProbedEffortsForCached(agentID, cached)
		}
	}
	var binary string
	if resolver, ok := item.Agent.(ports.AgentBinaryResolver); ok {
		lock := s.resolverMu[agentID]
		lock.Lock()
		resolved, err := resolver.ResolveBinary(ctx)
		lock.Unlock()
		if err == nil {
			binary = resolved
		}
	}
	persistCtx := s.ctx
	if persistCtx == nil {
		persistCtx = context.Background()
	}
	request, err := s.modelDiscoveryRequest(ctx, agentID, projectID, binary)
	if err != nil {
		if errors.Is(err, ports.ErrAgentAccountDefaultUnusable) {
			return s.keepCatalogUntilSignIn(persistCtx, item.Manifest.Name, cached, hasCached, policy, cached.BinaryVersion, generation), nil
		}
		return ports.AgentModelCatalog{}, err
	}
	// Fingerprints the same inputs the discovery run would read, so a change to
	// either the executable or the configuration behind it invalidates the cache.
	// Read before version and Discover so stored models never pair with newer config.
	discoveryStartedAt := s.nowUTC()
	configVersion, hasConfigVersion := s.catalogConfigFingerprint(ctx, request)
	version := s.discoverer.CatalogFingerprint(ctx, request)
	inputsChanged := hasCached && cached.BinaryVersion != version
	explicitlyInvalidated := hasCached && (cached.RefreshState == "queued" || cached.RefreshState == "refreshing")
	if hasCached && mode == modelLoadCached && cached.BinaryVersion == version {
		// A command-backed catalog can drift without the binary or its config
		// changing (a provider adds a model), which no fingerprint can see. Ask
		// cache-first clients to revalidate in the background once the catalog is
		// old enough, so staleness resolves itself instead of waiting for someone
		// to press a refresh button.
		cached.Catalog.RefreshRecommended = !modelCatalogRetriesExhausted(cached) && catalogNeedsRevalidation(catalogLastSuccess(cached.Catalog), s.now())
		return cached.Catalog, nil
	}

	if mode != modelLoadRefresh && mode != modelLoadSettledRetry && hasCached && !inputsChanged && !explicitlyInvalidated && modelCatalogRetriesExhausted(cached) {
		cached.Catalog.RefreshRecommended = false
		return cached.Catalog, nil
	}
	if mode != modelLoadRefresh && hasCached && !inputsChanged && !explicitlyInvalidated && !cached.RetryAt.IsZero() && s.now().Before(cached.RetryAt) {
		cached.Catalog.RefreshState = "error"
		cached.Catalog.RefreshError = cached.RefreshError
		cached.Catalog.RetryAt = modelCatalogRetryAt(cached.RetryAt)
		cached.Catalog.RefreshRecommended = true
		return cached.Catalog, nil
	}
	if !s.readyForModelUpdate(agentID) {
		// Readiness found nothing to discover with: keep serving the saved catalog
		// rather than recording a failure over it.
		if hasCached {
			return cached.Catalog, nil
		}
		fallback := policy
		fallback.BinaryVersion = version
		return fallback, nil
	}
	if mode == modelLoadRefresh || inputsChanged || explicitlyInvalidated {
		cached.RetryCount = 0
		cached.RetryAt = time.Time{}
		cached.RefreshError = ""
		cached.Catalog.RetryAt = nil
	}
	// Only an explicit user refresh surfaces a loading state. Automatic daily,
	// wake, and input-change revalidation keeps the last-known-good catalog
	// visible without causing cache subscribers to show a loader.
	if mode == modelLoadRefresh {
		_ = s.persistCatalogState(ctx, cached, hasCached, "refreshing", "", time.Time{}, generation)
	}
	if discovering != nil {
		discovering()
	}
	discovered, discoverErr := s.discoverer.Discover(ctx, request)
	discovered = applyCustomModelEntryPolicy(discovered, policy)
	discovered.BinaryVersion = version
	discoveredAt := s.nowUTC()
	// Record what this discovery actually inspected: an OpenCode refresh
	// inspects its selected model's effort capabilities and leaves every other
	// model unknown, while full-effort harnesses report every model. Probe
	// levels are device-local, so a credential-scoped catalog carries none.
	if projectID == "" {
		discovered.EffortProvenance = discoveryEffortProvenance(agentID, version, discoveredAt, discovered)
		savedCatalog := cached.Catalog
		if hasCached {
			discovered.Models, discovered.EffortProvenance = carrySavedModelEfforts(
				agentID, version, discovered.Models, discovered.EffortProvenance,
				savedCatalog, cached.BinaryVersion,
			)
		}
	}
	if errors.Is(discoverErr, ports.ErrAgentModelDiscoverySignInRequired) {
		return s.keepCatalogUntilSignIn(persistCtx, item.Manifest.Name, cached, hasCached, policy, version, generation), nil
	}
	if discoverErr != nil {
		warningCode := modelCatalogWarningCode(discoverErr)
		settledFailure := modelCatalogFailureIsSettled(discoverErr)
		// Discovery failures are not sent to Sentry: a missing, outdated or
		// misconfigured agent CLI (exec_exit included) is user setup state.
		// Provider model IDs are credential-scoped. Reuse a cached catalog only
		// when it was produced from the same discovery inputs; otherwise a revoked
		// key or provider switch could leave invalid IDs in the picker.
		// A CLI self-update alone leaves the credential-scoped models valid.
		binaryOnlyChange := inputsChanged && onlyBinaryChanged(cached.Catalog, configVersion, hasConfigVersion)
		cacheMatchesInputs := hasCached && (cached.BinaryVersion == version || binaryOnlyChange)
		if noteFailure != nil {
			noteFailure(modelLoadFailure{harness: item.Harness, warningCode: warningCode, err: discoverErr, staleFallback: cacheMatchesInputs && len(cached.Catalog.Models) > 0})
		}
		if cacheMatchesInputs && len(cached.Catalog.Models) > 0 {
			// Build the stale catalog on a copy: saveFailedCatalog reads the
			// previous failure (its warning code) from cached.
			stale := cached.Catalog
			// Adopt the current fingerprint so retries follow the normal budget.
			stale.BinaryVersion = version
			stale.Stale = true
			stale.Warning = discoverErr.Error()
			stale.WarningCode = warningCode
			stale.RefreshRecommended = true
			if quietBackgroundFailure(mode, cached, binaryOnlyChange, warningCode, settledFailure) &&
				(allowQuiet == nil || allowQuiet()) {
				// Still RefreshState "error", so it spends the retry budget.
				stale.Warning = ""
			}
			if err := s.saveFailedCatalog(persistCtx, cached, stale, generation, settledFailure); err != nil {
				stale.Warning = appendCacheWarning(stale.Warning)
			} else if updated, ok, _ := s.cachedCatalog(persistCtx, agentID, projectID); ok {
				return updated.Catalog, nil
			}
			return stale, nil
		}
		if len(discovered.Models) > 0 {
			discovered.Stale = true
			discovered.Warning = discoverErr.Error()
			discovered.WarningCode = warningCode
			discovered.RefreshRecommended = true
			previous := cached
			if !cacheMatchesInputs {
				previous.Catalog.LastSuccessAt = nil
				previous.Catalog.Metadata = catalogMetadata(request)
			} else {
				// previous shares cached's map; copy before adding a key.
				previous.Catalog.Metadata = maps.Clone(previous.Catalog.Metadata)
				if previous.Catalog.Metadata == nil {
					previous.Catalog.Metadata = catalogMetadata(request)
				}
			}
			// Partial models come from the current inputs whether or not the cache matched.
			if hasConfigVersion {
				previous.Catalog.Metadata[catalogConfigFingerprintKey] = configVersion
			}
			if projectID == "" {
				discovered = s.applyProbedEfforts(agentID, discovered, version, discoveredAt)
			}
			if err := s.saveFailedCatalog(persistCtx, previous, discovered, generation, settledFailure); err != nil {
				discovered.Warning = appendCacheWarning(discovered.Warning)
			} else if updated, ok, _ := s.cachedCatalog(persistCtx, agentID, projectID); ok {
				return updated.Catalog, nil
			}
			return discovered, nil
		}
		fallback := policy
		fallback.BinaryVersion = version
		fallback.Stale = true
		fallback.Warning = discoverErr.Error()
		fallback.WarningCode = warningCode
		fallback.RefreshRecommended = true
		// An empty catalog still carries retry history. Preserve it for the same
		// inputs so cold discovery failures eventually exhaust their retry budget.
		previous := cached
		if !cacheMatchesInputs {
			previous = decodedCatalog{Catalog: fallback, ProjectID: projectID}
			previous.Catalog.Metadata = catalogMetadata(request)
		}
		if err := s.saveFailedCatalog(persistCtx, previous, fallback, generation, settledFailure); err == nil {
			if updated, found, _ := s.cachedCatalog(persistCtx, agentID, projectID); found {
				return updated.Catalog, nil
			}
		}
		return fallback, nil
	}
	// A partial FX refresh updates successful connections and keeps only the
	// unavailable connections' previous models in the shared catalog.
	if agentID == "fx" && hasCached {
		unavailable := strings.Split(discovered.Metadata["unavailableProviders"], ",")
		for _, model := range cached.Catalog.Models {
			for _, provider := range unavailable {
				if provider != "" && model.Provider == provider {
					discovered.Models = append(discovered.Models, model)
					break
				}
			}
		}
	}
	now := discoveredAt
	discovered.ValidatedAt = now
	discovered.LastSuccessAt = &now
	discovered.InputFingerprint = version
	discovered.Metadata = catalogMetadata(request)
	if hasConfigVersion {
		discovered.Metadata[catalogConfigFingerprintKey] = configVersion
	}
	discovered.RefreshState = "idle"
	discovered.RefreshError = ""
	discovered.RetryAt = nil
	discovered.RefreshRecommended = false
	if projectID == "" {
		// A fresh discovery supersedes probe results for other inputs; for
		// these inputs it fills only models that discovery left without levels.
		s.forgetStaleProbedEfforts(agentID, version, discoveryStartedAt)
		discovered = s.withProbedEfforts(agentID, discovered)
	}
	if err := s.saveCatalog(persistCtx, projectID, discovered, generation, 0); err != nil {
		discovered.Warning = appendCacheWarning(discovered.Warning)
	}
	return discovered, nil
}

// keepCatalogUntilSignIn handles discovery skipped because the agent is
// clearly signed out. That is not a failure: no retry budget is spent and no
// retry timer is set. A cached catalog keeps its models but loses any earlier
// failure marker, and a first load stores an idle placeholder. Both carry the
// sign-in warning, so cache-first reads show it too. The record's validation
// times are cleared so it is due for revalidation regardless of when it last
// loaded: a sign-in made outside AO (for example from a terminal) is picked up
// by the next picker read or daemon start, not only by AO's own auth probe.
// The refresh state stays idle because the picker shows a spinner for queued.
func (s *Service) keepCatalogUntilSignIn(ctx context.Context, agentName string, cached decodedCatalog, hasCached bool, policy ports.AgentModelCatalog, version string, generation int64) ports.AgentModelCatalog {
	catalog := cached.Catalog
	if !hasCached {
		catalog = policy
		catalog.BinaryVersion = version
		catalog.InputFingerprint = version
	}
	catalog.ValidatedAt = time.Time{}
	catalog.LastSuccessAt = nil
	catalog.Stale = false
	catalog.Warning = agentName + " is not signed in; sign in to load its models"
	catalog.WarningCode = ports.ModelCatalogWarningAuthRequired
	catalog.RefreshState = "idle"
	catalog.RefreshError = ""
	catalog.RetryAt = nil
	catalog.RefreshRecommended = false
	if err := s.saveCatalog(ctx, cached.ProjectID, catalog, generation, 0); err != nil {
		catalog.Warning = appendCacheWarning(catalog.Warning)
	}
	return catalog
}

// modelCatalogWarningCode classifies a discovery failure that clients can
// resolve with the agent's own login.
func modelCatalogWarningCode(err error) string {
	switch {
	case errors.Is(err, ports.ErrAgentModelDiscoveryCredentialExpired):
		return ports.ModelCatalogWarningAuthExpired
	case errors.Is(err, ports.ErrAgentModelDiscoveryCredentialRejected),
		errors.Is(err, ports.ErrAgentModelDiscoverySignInRequired):
		return ports.ModelCatalogWarningAuthRequired
	default:
		return ""
	}
}

func applyCustomModelEntryPolicy(catalog, policy ports.AgentModelCatalog) ports.AgentModelCatalog {
	entryMode := policy.CustomModelEntry
	if entryMode == "" {
		if policy.AllowCustom {
			entryMode = ports.CustomModelEntryDirect
		} else {
			entryMode = ports.CustomModelEntryNone
		}
	}
	catalog.CustomModelEntry = entryMode
	catalog.AllowCustom = entryMode == ports.CustomModelEntryDirect
	return catalog
}

func appendCacheWarning(current string) string {
	const next = "Models loaded, but Orchestrator could not update the model cache."
	if strings.Contains(current, next) {
		return current
	}
	if current == "" {
		return next
	}
	return current + " " + next
}

type decodedCatalog struct {
	Catalog       ports.AgentModelCatalog
	ProjectID     string
	BinaryVersion string
	LastSuccessAt time.Time
	RefreshState  string
	RefreshError  string
	RetryCount    int64
	RetryAt       time.Time
	Generation    int64
}

func (s *Service) cachedCatalog(ctx context.Context, agentID, projectID string) (decodedCatalog, bool, error) {
	if s.cache == nil {
		return decodedCatalog{}, false, nil
	}
	record, ok, err := s.cache.GetAgentModelCatalog(ctx, agentID, projectID)
	if agentID == string(domain.HarnessOpenCodeV2) {
		if ctx.Err() != nil {
			return decodedCatalog{}, false, ctx.Err()
		}
		key := agentID + "\x00" + projectID
		s.modelCacheMu.Lock()
		if unsaved, found := s.unsavedCatalogs[key]; found {
			if err != nil || !ok || unsaved.Generation >= record.Generation {
				record, ok, err = unsaved, true, nil
			} else {
				delete(s.unsavedCatalogs, key)
			}
		}
		s.modelCacheMu.Unlock()
	}
	if err != nil || !ok {
		return decodedCatalog{}, ok, err
	}
	var catalog ports.AgentModelCatalog
	if err := json.Unmarshal([]byte(record.CatalogJSON), &catalog); err != nil {
		return decodedCatalog{}, false, errors.Errorf("decode cached model catalog for %s: %w", agentID, err)
	}
	if catalog.Models == nil {
		catalog.Models = []ports.AgentModelInfo{}
	}
	catalog.EffortProvenance, catalog.RetainedEffortMeasurements = effortStateFromMetadata(record.MetadataJSON)
	if catalog.LastSuccessAt == nil || catalog.LastSuccessAt.IsZero() {
		lastSuccess := record.LastSuccessAt
		if lastSuccess.IsZero() {
			lastSuccess = catalog.ValidatedAt
		}
		if !lastSuccess.IsZero() {
			catalog.LastSuccessAt = &lastSuccess
		}
	}
	catalog.RefreshState = record.RefreshState
	catalog.RefreshError = record.RefreshError
	catalog.RetryAt = modelCatalogRetryAt(record.RetryAt)
	return decodedCatalog{Catalog: catalog, ProjectID: record.ProjectID, BinaryVersion: record.BinaryVersion, LastSuccessAt: catalogLastSuccess(catalog), RefreshState: record.RefreshState, RefreshError: record.RefreshError, RetryCount: record.RetryCount, RetryAt: record.RetryAt, Generation: record.Generation}, true, nil
}

func catalogLastSuccess(catalog ports.AgentModelCatalog) time.Time {
	if catalog.LastSuccessAt == nil {
		return time.Time{}
	}
	return *catalog.LastSuccessAt
}

func (s *Service) saveCatalog(ctx context.Context, projectID string, catalog ports.AgentModelCatalog, generation, retryCount int64) error {
	if s.cache == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if attempt := catalogWriteAttempt.Load(); attempt != nil {
		(*attempt)(catalog.AgentID, projectID)
	}
	if !s.lockCatalogWrite(ctx) {
		return ctx.Err()
	}
	defer s.catalogWriteMu.Unlock()
	return s.saveCatalogLocked(ctx, projectID, catalog, generation, retryCount)
}

// saveCatalogLocked writes catalog while the caller holds catalogWriteMu. For
// the device catalog it overlays remembered probe levels, so a save that began
// before a probe finished cannot persist a catalog missing them.
func (s *Service) saveCatalogLocked(ctx context.Context, projectID string, catalog ports.AgentModelCatalog, generation, retryCount int64) error {
	if s.cache == nil {
		return nil
	}
	if projectID == "" {
		catalog = s.withProbedEfforts(catalog.AgentID, catalog)
		merged, err := s.mergeRetainedEffortMeasurements(ctx, catalog)
		if err != nil {
			// The current row could not be read, so the retained measurements it
			// holds cannot be merged. Skip the upsert rather than replacing the
			// row with incomplete measurement state.
			return err
		}
		catalog = merged
	}
	data, err := json.Marshal(catalog)
	if err != nil {
		return errors.Errorf("encode model catalog for %s: %w", catalog.AgentID, err)
	}
	metadata := catalogRecordMetadata(catalog)
	record := ports.CachedAgentModelCatalog{
		AgentID:          catalog.AgentID,
		ProjectID:        projectID,
		BinaryVersion:    catalog.BinaryVersion,
		CatalogJSON:      string(data),
		Source:           catalog.Source,
		FetchedAt:        catalog.FetchedAt,
		MetadataJSON:     metadata,
		InputFingerprint: catalog.InputFingerprint,
		LastSuccessAt:    catalogLastSuccess(catalog),
		RefreshState:     catalog.RefreshState,
		RefreshError:     catalog.RefreshError,
		RetryCount:       retryCount,
		RetryAt:          catalogRetryTime(catalog.RetryAt),
		Generation:       generation,
	}
	err = s.cache.UpsertAgentModelCatalog(ctx, record)
	if catalog.AgentID == string(domain.HarnessOpenCodeV2) {
		// Refresh requests return before migration finishes. Polling must still
		// receive its result if the final cache write fails, rather than the old
		// idle catalog or a permanent refreshing state. Keep all retry metadata.
		key := catalog.AgentID + "\x00" + projectID
		s.modelCacheMu.Lock()
		defer s.modelCacheMu.Unlock()
		if previous, ok := s.unsavedCatalogs[key]; !ok || previous.Generation <= generation {
			if err == nil {
				delete(s.unsavedCatalogs, key)
			} else {
				catalog.Warning = appendCacheWarning(catalog.Warning)
				data, _ = json.Marshal(catalog) // This catalog was successfully encoded above.
				record.CatalogJSON = string(data)
				if s.unsavedCatalogs == nil {
					s.unsavedCatalogs = make(map[string]ports.CachedAgentModelCatalog)
				}
				s.unsavedCatalogs[key] = record
			}
		}
	}
	return err
}

// catalogConfigFingerprintKey is the metadata key for the binary-less discovery fingerprint.
const catalogConfigFingerprintKey = "configFingerprint"

// catalogConfigFingerprintVersion keeps an empty fingerprint (cursor, agy) distinct from none.
const catalogConfigFingerprintVersion = "v1:"

// catalogConfigFingerprint skips claude-code, whose provider is only known by running the binary.
func (s *Service) catalogConfigFingerprint(ctx context.Context, request ports.AgentModelDiscoveryRequest) (string, bool) {
	if request.AgentID == string(domain.HarnessClaudeCode) {
		return "", false
	}
	request.Binary = ""
	return catalogConfigFingerprintVersion + s.discoverer.CatalogFingerprint(ctx, request), true
}

// quietBackgroundFailure hides transient automatic failures after a CLI self-update until retries run out.
func quietBackgroundFailure(mode modelLoadMode, cached decodedCatalog, binaryOnlyChange bool, warningCode string, settled bool) bool {
	if mode == modelLoadRefresh || warningCode != "" || settled {
		return false
	}
	// saveFailedCatalog stores this failure as attempt RetryCount+1.
	if cached.RetryCount+1 > int64(modelCatalogMaxRetries) {
		return false
	}
	previouslyQuiet := cached.RefreshState == "error" && cached.RefreshError == ""
	return binaryOnlyChange || previouslyQuiet
}

// onlyBinaryChanged reports whether only the executable changed since the catalog was saved.
func onlyBinaryChanged(cached ports.AgentModelCatalog, configVersion string, hasConfigVersion bool) bool {
	stored, recorded := cached.Metadata[catalogConfigFingerprintKey]
	return recorded && hasConfigVersion && stored == configVersion
}

func catalogMetadata(request ports.AgentModelDiscoveryRequest) map[string]string {
	metadata := map[string]string{"scope": "global"}
	if request.WorkingDir != "" {
		metadata["scope"] = "project"
	}
	if request.Binary != "" {
		metadata["binary"] = request.Binary
	}
	return metadata
}

// catalogEffortProvenanceKey and catalogEffortMeasurementsKey are the
// cache-record metadata keys holding the daemon-internal per-model effort
// provenance and the measurements retained for other discovery inputs; they are
// never part of the public catalog metadata clients receive.
const (
	catalogEffortProvenanceKey   = "effortProvenance"
	catalogEffortMeasurementsKey = "effortMeasurements"
)

// catalogRecordMetadata serializes the public catalog metadata together with
// the internal effort provenance and retained measurements for the cache
// record's metadata column.
func catalogRecordMetadata(catalog ports.AgentModelCatalog) string {
	metadata := make(map[string]any, len(catalog.Metadata)+2)
	for key, value := range catalog.Metadata {
		metadata[key] = value
	}
	if len(catalog.EffortProvenance) > 0 {
		metadata[catalogEffortProvenanceKey] = catalog.EffortProvenance
	}
	if len(catalog.RetainedEffortMeasurements) > 0 {
		metadata[catalogEffortMeasurementsKey] = catalog.RetainedEffortMeasurements
	}
	encoded, err := json.Marshal(metadata)
	if err != nil {
		return "{}"
	}
	return string(encoded)
}

// effortStateFromMetadata restores the effort provenance and retained
// measurements saved in a cache record's metadata column.
func effortStateFromMetadata(raw string) (map[string]ports.ModelEffortProvenance, []ports.ModelEffortMeasurement) {
	if raw == "" {
		return nil, nil
	}
	var metadata struct {
		EffortProvenance   map[string]ports.ModelEffortProvenance `json:"effortProvenance"`
		EffortMeasurements []ports.ModelEffortMeasurement         `json:"effortMeasurements"`
	}
	if json.Unmarshal([]byte(raw), &metadata) != nil {
		return nil, nil
	}
	return metadata.EffortProvenance, metadata.EffortMeasurements
}

func (s *Service) persistCatalogState(ctx context.Context, cached decodedCatalog, hasCached bool, state, message string, retryAt time.Time, generation int64) error {
	if !hasCached {
		return nil
	}
	catalog := cached.Catalog
	catalog.RefreshState = state
	catalog.RefreshError = message
	catalog.RetryAt = modelCatalogRetryAt(retryAt)
	return s.saveCatalog(ctx, cached.ProjectID, catalog, generation, cached.RetryCount)
}

func (s *Service) saveFailedCatalog(ctx context.Context, previous decodedCatalog, catalog ports.AgentModelCatalog, generation int64, settled bool) error {
	retryCount := previous.RetryCount + 1
	if !settled && storedFailureIsSettled(previous.Catalog) {
		// A settled failure spent the budget at once. A different failure after
		// it (a rediscovery that timed out, say) gets the normal retries again.
		retryCount = 1
	}
	s.markSettledCatalog(catalog.AgentID, previous.ProjectID, settled)
	if settled && retryCount <= int64(modelCatalogMaxRetries) {
		// Spend the retry budget at once: no background retries. A read
		// rediscovers it instead (claimSettledRediscovery).
		retryCount = int64(modelCatalogMaxRetries) + 1
	}
	catalog.LastSuccessAt = previous.Catalog.LastSuccessAt
	catalog.RefreshState = "error"
	catalog.RefreshError = catalog.Warning
	catalog.InputFingerprint = catalog.BinaryVersion
	catalog.Metadata = previous.Catalog.Metadata
	catalog.RetryAt = nil
	catalog.RefreshRecommended = retryCount <= int64(modelCatalogMaxRetries)
	var retryDelay time.Duration
	if retryCount <= int64(modelCatalogMaxRetries) {
		retryDelay = modelCatalogRetryDelays[retryCount-1]
		retryAt := s.now().Add(retryDelay).UTC()
		catalog.RetryAt = &retryAt
	}
	if err := s.saveCatalog(ctx, previous.ProjectID, catalog, generation, retryCount); err != nil {
		return err
	}
	if catalog.RetryAt != nil && s.cache != nil {
		retryAt := *catalog.RetryAt
		time.AfterFunc(retryDelay, func() {
			if s.ctx.Err() != nil {
				return
			}
			record, ok, err := s.cache.GetAgentModelCatalog(s.ctx, catalog.AgentID, previous.ProjectID)
			if err != nil || !ok || record.Generation != generation || record.RefreshState != "error" || !record.RetryAt.Equal(retryAt) {
				return
			}
			_, _ = s.revalidateModels(s.ctx, catalog.AgentID, previous.ProjectID)
		})
	}
	return nil
}

func modelCatalogRetriesExhausted(cached decodedCatalog) bool {
	return cached.RefreshState == "error" && cached.RetryCount > int64(modelCatalogMaxRetries)
}

func modelCatalogRetryAt(value time.Time) *time.Time {
	if value.IsZero() {
		return nil
	}
	value = value.UTC()
	return &value
}

func catalogRetryTime(value *time.Time) time.Time {
	if value == nil {
		return time.Time{}
	}
	return value.UTC()
}

func (s *Service) agent(agentID string) (agentregistry.HarnessAgent, bool) {
	for _, item := range s.agents {
		if string(item.Harness) == agentID {
			return item, true
		}
	}
	return agentregistry.HarnessAgent{}, false
}

// ResolveAgentBinary resolves one harness through its shipped adapter. This is
// the shared boundary for features that must launch the same executable normal
// session startup recognizes, including managed locations outside PATH.
func (s *Service) ResolveAgentBinary(ctx context.Context, agentID string) (string, error) {
	item, ok := s.agent(agentID)
	if !ok {
		return "", apierr.Invalid("AGENT_UNKNOWN", fmt.Sprintf("unknown agent %q", agentID), nil)
	}
	resolver, ok := item.Agent.(ports.AgentBinaryResolver)
	if !ok {
		return "", errors.Errorf("agent %s: %w", agentID, ports.ErrAgentBinaryNotFound)
	}
	lock := s.resolverMu[agentID]
	lock.Lock()
	defer lock.Unlock()
	return resolver.ResolveBinary(ctx)
}

// modelCatalogSettledReadFloor is the least time between the end of one
// rediscovery a read started for a catalog that failed for a settled reason
// and the start of the next. Measured from the end, a run slower than the
// views' poll interval cannot be followed at once by another started by the
// poll that sees its result.
const modelCatalogSettledReadFloor = 10 * time.Second

func settledCatalogKey(agentID, projectID string) string { return agentID + "\x00" + projectID }

// markSettledCatalog records whether the catalog's latest failure was settled.
// A settled failure saved after a read started a rediscovery restarts the
// floor from now, the end of that run. The first settled failure leaves the
// floor open, so the next read rediscovers at once.
func (s *Service) markSettledCatalog(agentID, projectID string, settled bool) {
	s.settledMu.Lock()
	defer s.settledMu.Unlock()
	key := settledCatalogKey(agentID, projectID)
	if !settled {
		delete(s.settledCatalogs, key)
		return
	}
	if s.settledCatalogs == nil {
		s.settledCatalogs = make(map[string]time.Time)
	}
	if last, ok := s.settledCatalogs[key]; !ok {
		s.settledCatalogs[key] = time.Time{}
	} else if !last.IsZero() {
		s.settledCatalogs[key] = s.now()
	}
}

// claimSettledRediscovery reports whether a read should rediscover a catalog
// whose last failure was settled, and records that it does. storedSettled is
// what the saved catalog says, so a settled failure saved before a daemon
// restart is still rediscovered by the next read.
func (s *Service) claimSettledRediscovery(agentID, projectID string, storedSettled bool) bool {
	s.settledMu.Lock()
	defer s.settledMu.Unlock()
	key := settledCatalogKey(agentID, projectID)
	last, ok := s.settledCatalogs[key]
	if !ok && !storedSettled {
		return false
	}
	if s.settledCatalogs == nil {
		s.settledCatalogs = make(map[string]time.Time)
	}
	now := s.now()
	if !last.IsZero() && now.Sub(last) < modelCatalogSettledReadFloor {
		return false
	}
	s.settledCatalogs[key] = now
	return true
}

// modelCatalogFailureIsSettled reports a discovery failure that only the user
// can change: no model configuration, a rejected or expired credential, or a
// CLI that says it is not signed in. Retrying it on a timer runs the CLI again
// for the same answer, so it waits for the next real request instead: a read
// (a picker opening, see claimSettledRediscovery), a refresh, a binary change.
// An expired login is not a sign-out (the CLI renews it on its next run), but
// a timer would only repeat the same failed listing; the next read's
// rediscovery picks up the renewal.
func modelCatalogFailureIsSettled(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ports.ErrAgentModelConfigurationMissing) ||
		errors.Is(err, ports.ErrAgentModelDiscoveryCredentialRejected) ||
		errors.Is(err, ports.ErrAgentModelDiscoveryCredentialExpired) {
		return true
	}
	// A proxy asking for its own credentials is not the agent's sign-in.
	text := strings.ReplaceAll(strings.ToLower(err.Error()), "proxy authentication required", "")
	// A failure read back from a saved catalog is only its text.
	for _, sentinel := range []error{ports.ErrAgentModelConfigurationMissing, ports.ErrAgentModelDiscoveryCredentialRejected, ports.ErrAgentModelDiscoveryCredentialExpired} {
		if strings.Contains(text, strings.ToLower(sentinel.Error())) {
			return true
		}
	}
	// A gateway or server error that mentions sign-in is the service failing,
	// not the agent signed out: it keeps the timed retries.
	if modelCatalogServerFailure.MatchString(text) {
		return false
	}
	for _, phrase := range []string{"not logged in", "not currently logged in", "authentication required", "set an auth method", "please log in", "please sign in", "not signed in"} {
		if strings.Contains(text, phrase) {
			return true
		}
	}
	return false
}

// modelCatalogServerFailure matches failure text from a gateway or an HTTP
// server error (5xx).
var modelCatalogServerFailure = regexp.MustCompile(`gateway|\b(?:http|status)[ :]*5\d\d\b|\b5\d\d (?:internal|bad|service|gateway)`)

// storedFailureIsSettled reports whether a saved catalog's last discovery
// failed for a settled reason, from the failure text it keeps.
func storedFailureIsSettled(catalog ports.AgentModelCatalog) bool {
	if catalog.RefreshState != "error" {
		return false
	}
	// A sign-in failure keeps its code; its saved text may be provider wording
	// (an expired Claude Code login, say) that no phrase below matches.
	if catalog.WarningCode != "" {
		return true
	}
	text := catalog.RefreshError
	if text == "" {
		text = catalog.Warning
	}
	return text != "" && modelCatalogFailureIsSettled(errors.New(text))
}
