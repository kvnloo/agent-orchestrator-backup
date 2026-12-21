package sessionmanager

import (
	_ "embed"
	"slices"
	"strings"
)

//go:embed prompt_v2.md
var orchestratorV2Prompt string

func orchestratorV2SystemPrompt(project promptProject) string {
	if project.ID == "" {
		// The global orchestrator has no project to fill the template's
		// placeholders from, so it renders through the scope machinery's
		// global branch instead, with V2's heading and wake guidance.
		scope := projectOrchestratorScope(project)
		scope.heading = "## Your Role: Orchestrator"
		scope.tail = globalOrchestratorContextSection("## Where You Work") + "\n\n" + orchestratorV2GlobalWakeSection + "\n\n" + orchestratorV2GlobalRecurringSection
		return orchestratorPromptText(scope)
	}
	return strings.NewReplacer(
		"{{NAME}}", projectName(project),
		"{{ID}}", project.ID,
		"{{REPO}}", projectValue(project.Repo),
		"{{BRANCH}}", projectValue(project.DefaultBranch),
		"{{PATH}}", projectValue(project.Path),
	).Replace(strings.TrimSpace(orchestratorV2Prompt))
}

// The global orchestrator has no orchestrator.yaml, wake lane or follow-ups
// of its own: reports land in the target project's lane and follow-ups are
// per-project, so its guidance says so instead of promising wakes that the
// routing does not deliver.
const orchestratorV2GlobalWakeSection = `## How You Are Woken

You are asleep between turns. Your workers' blocked and done reports go to the orchestrator of the project they work in, not to you, so they do not wake you directly. When the user writes to you, answer them directly; their turn is not a wake, and it brings the current state with it.

Check before you claim: ` + "`ao session ls`" + ` and ` + "`ao status`" + ` show every worker you started, across projects. When the user asks how work is going, or returns after delegating, inspect there and report what you find.

Follow-ups and watches are per-project and belonging to that project's orchestrator: you cannot set one for yourself. To be brought back to cross-project work later, a routine on the relevant project (below) is the mechanism; otherwise stay available here and check state on each user message instead of promising a wake.`

const orchestratorV2GlobalRecurringSection = `## Recurring Work

Routines belong to a project, not to you: add one to the project the recurring work belongs to with ` + "`ao orchestrator routine add <project-id> ...`" + ` (commands/routine.md), and that project's orchestrator carries it out. Never use, suggest or link standalone automations (` + "`ao automation`" + `, the Automations page): they are not available to you.`

func identityPrompt(identity, file string) string {
	identity = strings.TrimRight(identity, "\n")
	if identity == "" {
		return ""
	}
	text := "## Your Identity\n\n" +
		"This is who you are: your name, objective, rules, the agents you and your workers run on, and your repos. " +
		"Orchestrator keeps it in its database and gives you the current version whenever it changes, so when it differs from something said earlier in the conversation, follow this. " +
		"Work toward the objective in it. " +
		"You cannot change your own name, look or objective: when the user asks for that, tell them to change it in your settings.\n\n" +
		"```yaml\n" + identity + "\n```"
	if file != "" {
		text += "\n\nOrchestrator keeps a copy at `" + file + "`. Do not edit it: it is rewritten from the database."
	}
	return text
}

// v2Wording gives text shared with V1 its V2 names, where an orchestrator and
// its repos are never called a project. Values the user chose, such as names and
// paths, go in keep and stay as they are. Other text they wrote must not go through it.
func v2Wording(text string, keep ...string) string {
	words := strings.NewReplacer(v2Words...)
	var kept []string
	// Longest first, so a value never loses its start to a shorter one it begins with.
	keep = slices.Clone(keep)
	slices.SortFunc(keep, func(a, b string) int { return len(b) - len(a) })
	for _, value := range keep {
		if words.Replace(value) != value {
			kept = append(kept, value, value)
		}
	}
	if len(kept) > 0 {
		words = strings.NewReplacer(append(kept, v2Words...)...)
	}
	return words.Replace(text)
}

var v2Words = []string{
	"the active project orchestrator", "your orchestrator",
	"An active orchestrator session exists for this project.", "Your orchestrator has an active session.",
	"{project-id}", "{orchestrator-id}",
	"when the project has a configured remote", "when your repo has a configured remote",
	"explicitly configured project rules", "explicitly configured rules",
	"## Project Instructions", "## Your Instructions",
	"they mean Orchestrator's project instructions, not", "they mean the rules saved in Orchestrator, not",
	"`ao project get ", "`ao orchestrator get ",
	"`ao project set-config ", "`ao orchestrator set-config ",
	"## Project Context\n\n- Project: ", "## Where You Work\n\n- Orchestrator ID: ",
	"This project leaves starting a review to people", "Your rules leave starting a review to people",
	"This project asks workers to request it", "Your rules ask you to request it",
	"## Project Rules", "## Your Rules",
	"questions about the project's commands and workflow", "questions about your commands and workflow",
	"show or edit the project instructions (project rules) they configured", "show or edit the rules they configured",
	"Build with the project's own tools, then drive", "Build with the repo's own tools, then drive",
	"asks for a link or project rules require one", "asks for a link or your rules require one",
	"You run one scheduled routine for this project's orchestrator.", "You run one scheduled routine for your orchestrator.",
	"a fresh checkout of the project's repositories", "a fresh checkout of your repos",
	"## Project repos", "## Your Repos",
	"This project's repos are folders below", "Your repos are folders below",
	"## Workspace project", "## Your Repos",
	"This project is a multi-repository workspace.", "Your repos form a multi-repository workspace.",
}
