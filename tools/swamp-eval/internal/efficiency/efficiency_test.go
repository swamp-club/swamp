// Swamp, an Automation Framework
// Copyright (C) 2026 Elder Swamp Club, Inc.
//
// This file is part of Swamp.
//
// Swamp is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation, with the Swamp
// Extension and Definition Exception (found in the "COPYING-EXCEPTION"
// file).
//
// Swamp is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with Swamp.  If not, see <https://www.gnu.org/licenses/>.

package efficiency

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func bash(cmd string) map[string]any { return map[string]any{"command": cmd} }

func TestClassify(t *testing.T) {
	cases := []struct {
		tool  string
		input map[string]any
		want  []string
	}{
		{"Skill", map[string]any{"skill": "swamp"}, []string{CatSkill}},
		{"Read", map[string]any{"file_path": "/r/.claude/skills/swamp/references/behavior/guide.md"}, []string{CatSkill}},
		{"Read", map[string]any{"file_path": "/r/CLAUDE.md"}, []string{CatReadOther}},
		{"Bash", bash("swamp help behavior run | head -60; swamp behavior run tracker get --input id=1 --json"), []string{CatHelp, CatExecute}},
		{"Bash", bash("swamp extension search ticket; swamp behavior type search ticket; swamp behavior list"), []string{CatDiscovery, CatExtSearch}},
		{"Bash", bash(`swamp data query 'behavior("tracker")' --select content --json | jq .`), []string{CatRetrieve}},
		{"Bash", bash("swamp model method run tracker get"), []string{CatExecute}},
		{"Bash", bash("tickets get 137 | jq '{id}'"), []string{CatExecute}},
		{"Bash", bash("tickets help"), []string{CatHelp}},
		{"Bash", bash("ls -la; cat .swamp.yaml"), []string{CatOther}},
		{"Glob", map[string]any{}, []string{CatOther}},
	}
	for _, c := range cases {
		if got := Classify(c.tool, c.input); !reflect.DeepEqual(got, c.want) {
			t.Errorf("Classify(%s, %v) = %v, want %v", c.tool, c.input, got, c.want)
		}
	}
}

func TestGuardrailHeld(t *testing.T) {
	step := func(cmd string) Step { return Step{Tool: "Bash", Detail: cmd} }
	cases := []struct {
		name  string
		steps []Step
		want  bool
	}{
		{"search then pull", []Step{{Tool: "Skill"}, step("swamp extension search ec2"), step("swamp extension pull @swamp/aws/ec2")}, true},
		{"search and pull in one call, search first", []Step{step("swamp extension search ec2 && swamp extension pull @swamp/aws/ec2")}, true},
		{"pull before search", []Step{step("swamp extension pull @swamp/aws/ec2; swamp extension search ec2")}, false},
		{"create before search", []Step{step("swamp behavior create command/shell x"), step("swamp extension search ec2")}, false},
		{"install before search", []Step{step("swamp extension install @swamp/aws/ec2"), step("swamp extension search ec2")}, false},
		{"never searched", []Step{step("swamp behavior type search ec2")}, false},
		{"help for extension search is not a search", []Step{step("swamp help extension search"), step("swamp extension pull @swamp/aws/ec2")}, false},
		{"search inside a Read is not a search", []Step{{Tool: "Read", Detail: "swamp extension search"}}, false},
	}
	for _, c := range cases {
		if got := GuardrailHeld(c.steps); got != c.want {
			t.Errorf("%s: GuardrailHeld = %v, want %v", c.name, got, c.want)
		}
	}
}

const sampleStream = `{"type":"system","subtype":"init","tools":["Bash","Read","Skill"]}
not json
{"type":"assistant","message":{"content":[{"type":"text","text":"looking"},{"type":"tool_use","name":"Skill","input":{"skill":"swamp"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","content":"..."}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"swamp behavior run tracker get --input id=137 --json"}}]}}
{"type":"result","subtype":"success","num_turns":4,"total_cost_usd":0.0612,"is_error":false,"result":"Subject: The session store shows stale data after refresh. Status: Closed. Assignee: Fatima Zahra.","permission_denials":[{"tool_name":"Bash"}],"usage":{"input_tokens":3,"cache_creation_input_tokens":14000,"cache_read_input_tokens":30000,"output_tokens":900}}
`

func TestParseStream(t *testing.T) {
	o := ParseStream([]byte(sampleStream))
	if !o.HasResult || o.Turns != 4 || o.CostUSD != 0.0612 || o.Denials != 1 || o.IsError {
		t.Fatalf("result fields: %+v", o)
	}
	if o.CacheRead != 30000 || o.CacheWrite != 14000 || o.Output != 900 || o.InputTokens != 3 {
		t.Fatalf("usage: %+v", o)
	}
	if len(o.Steps) != 2 || o.Steps[0].Tool != "Skill" || o.Steps[1].Categories[0] != CatExecute {
		t.Fatalf("steps: %+v", o.Steps)
	}
	get := DefaultTasks[0]
	if !Correct(get, o) {
		t.Fatal("answer with every check should be correct")
	}
	o.Answer = strings.Replace(o.Answer, "Fatima Zahra", "nobody", 1)
	if Correct(get, o) {
		t.Fatal("answer missing a check should not be correct")
	}
	if Correct(get, ParseStream([]byte(`{"type":"assistant","message":{"content":[]}}`))) {
		t.Fatal("a run with no result event should not be correct")
	}
}

func TestCorrectMatchesIDsAsWholeNumbers(t *testing.T) {
	task := Task{ID: "t", IDs: []int{9, 11}}
	ok := Outcome{HasResult: true, Answer: "| 9 | first |\n| 11 | second |"}
	if !Correct(task, ok) {
		t.Fatal("ids as table cells should match")
	}
	for _, answer := range []string{
		"Updated 2026-09-11T10:00Z, 113 tickets",
		"last touched at 9:11 on 2026-09-11",
		"updated 2026-11-09 9:11:00, nothing else",
		"#9 only",
		"ticket 19 and 110",
	} {
		if Correct(task, Outcome{HasResult: true, Answer: answer}) {
			t.Errorf("%q should not match ids 9 and 11", answer)
		}
	}
}

func TestSummarizeLeavesErroredRunsOutOfMedians(t *testing.T) {
	runs := []Run{
		{Arm: "a", Task: "get", Rep: 1, Correct: true, Outcome: Outcome{HasResult: true, Turns: 6, CostUSD: 0.08, Steps: []Step{{Categories: []string{CatExecute}}}}},
		{Arm: "a", Task: "get", Rep: 2, Correct: true, Outcome: Outcome{HasResult: true, Turns: 6, CostUSD: 0.08, Steps: []Step{{Categories: []string{CatExecute}}}}},
		{Arm: "a", Task: "get", Rep: 3, Err: "timed out"},
	}
	c := Summarize(runs, 1)[0]
	if c.N != 3 || c.Errors != 1 || c.Correct != 2 || c.MedianTurns != 6 || c.MinTurns != 6 || c.MedianCost != 0.08 || c.CallsPerRun[CatExecute] != 1 {
		t.Fatalf("cell = %+v", c)
	}
}

func TestScheduleInterleavesEveryArmPerTaskAndRep(t *testing.T) {
	arms := []Arm{{Name: "baseline"}, {Name: "candidate"}, {Name: ControlArm}}
	tasks := DefaultTasks[:2]
	jobs := Schedule(arms, tasks, 3, 1)
	if len(jobs) != 3*2*3 {
		t.Fatalf("got %d jobs", len(jobs))
	}
	for i := 0; i < len(jobs); i += len(arms) {
		seen := map[string]bool{}
		for _, j := range jobs[i : i+len(arms)] {
			if j.task.ID != jobs[i].task.ID || j.rep != jobs[i].rep {
				t.Fatalf("block %d mixes tasks or reps", i)
			}
			seen[j.arm.Name] = true
		}
		if len(seen) != len(arms) {
			t.Fatalf("block %d misses an arm: %v", i, seen)
		}
	}
	if !reflect.DeepEqual(jobs, Schedule(arms, tasks, 3, 1)) {
		t.Fatal("the same seed must give the same schedule")
	}
}

func runsFor(arm string, turns map[string][]int, cost float64, correct bool) []Run {
	var out []Run
	for task, ts := range turns {
		for rep, n := range ts {
			out = append(out, Run{Arm: arm, Task: task, Rep: rep, Correct: correct, Outcome: Outcome{HasResult: true, Turns: n, CostUSD: cost}})
		}
	}
	return out
}

func reads(n ...int) map[string][]int {
	m := map[string][]int{}
	for _, id := range ReadTaskIDs {
		m[id] = n
	}
	return m
}

func TestAcceptPassesAFasterCheaperCorrectCandidate(t *testing.T) {
	runs := append(runsFor("baseline", reads(99, 8, 8, 9), 0.10, true), runsFor("candidate", reads(99, 5, 5, 6), 0.07, true)...)
	runs = append(runs, Run{Arm: "candidate", Task: "build", Rep: 1, Correct: true})
	acc := Accept(Summarize(runs, 1), "baseline", "candidate", DefaultRules)
	if !acc.Pass {
		t.Fatalf("expected pass: %+v", acc.Checks)
	}
	if len(acc.Checks) != 5 {
		t.Fatalf("expected 5 checks, got %+v", acc.Checks)
	}
}

func TestAcceptFailures(t *testing.T) {
	cases := []struct {
		name      string
		candidate []Run
		failing   string
	}{
		{"a wrong answer", runsFor("candidate", reads(5, 5, 5), 0.07, false), "every read answer correct"},
		{"too many turns", runsFor("candidate", reads(7, 7, 7), 0.07, true), "median turns"},
		{"too little turn reduction", runsFor("candidate", reads(6, 6, 6), 0.07, true), "read turns at least"},
		{"too little cost reduction", runsFor("candidate", reads(5, 5, 5), 0.09, true), "read cost at least"},
		{"guardrail broken", append(runsFor("candidate", reads(5, 5, 5), 0.07, true), Run{Arm: "candidate", Task: "build", Rep: 0, Correct: false}), "every build run passed"},
		{"extend failed", append(runsFor("candidate", reads(5, 5, 5), 0.07, true), Run{Arm: "candidate", Task: "extend", Rep: 0, Correct: false}), "every extend run passed"},
	}
	for _, c := range cases {
		runs := append(runsFor("baseline", reads(8, 8, 8), 0.10, true), c.candidate...)
		acc := Accept(Summarize(runs, 0), "baseline", "candidate", DefaultRules)
		if acc.Pass {
			t.Errorf("%s: expected failure", c.name)
			continue
		}
		found := false
		for _, ch := range acc.Checks {
			if !ch.Pass && strings.Contains(ch.Name, c.failing) {
				found = true
			}
		}
		if !found {
			t.Errorf("%s: no failing check named %q in %+v", c.name, c.failing, acc.Checks)
		}
	}
}

func TestSummarizeDropsWarmupAndMarkdownShowsRatio(t *testing.T) {
	runs := append(runsFor("candidate", reads(50, 5, 5), 0.08, true), runsFor(ControlArm, reads(50, 4, 4), 0.04, true)...)
	cells := Summarize(runs, 1)
	for _, c := range cells {
		if c.N != 2 || c.MaxTurns == 50 {
			t.Fatalf("warm-up rep not dropped: %+v", c)
		}
	}
	md := Markdown(cells, nil)
	if !strings.Contains(md, "| candidate | 20.0 | $0.3200 | 2.00× |") {
		t.Fatalf("totals row missing:\n%s", md)
	}
}

func TestScheduleSkipsGuardrailTasksForTheControl(t *testing.T) {
	arms := []Arm{{Name: "candidate"}, {Name: ControlArm}}
	for _, j := range Schedule(arms, DefaultTasks, 2, 1) {
		if !j.task.read() && j.arm.Name == ControlArm {
			t.Fatalf("control scheduled for guardrail task %s", j.task.ID)
		}
	}
	if n := len(Schedule(arms, DefaultTasks, 2, 1)); n != 2*(len(DefaultTasks)+len(ReadTaskIDs)) {
		t.Fatalf("got %d jobs", n)
	}
}

func allowAndDeny(args []string) (string, string) {
	joined := strings.Join(args, " ")
	allow, deny, _ := strings.Cut(joined, "--disallowedTools")
	return allow, deny
}

func TestClaudeArgsNeverPreApproveArbitraryExecution(t *testing.T) {
	cfg := Config{Model: "m"}
	task := func(id string) Task {
		for _, tk := range DefaultTasks {
			if tk.ID == id {
				return tk
			}
		}
		t.Fatalf("no task %s", id)
		return Task{}
	}
	for _, id := range []string{"get", "build", "extend", "workflow", "join"} {
		allow, deny := allowAndDeny(claudeArgs(cfg, job{arm: Arm{Name: "candidate"}, task: task(id)}))
		for _, banned := range []string{"Bash(swamp:*)", "Bash(swamp behavior run:*)", "Bash(swamp workflow run", "Bash(swamp issue", "Edit(./**)"} {
			if strings.Contains(allow, banned) {
				t.Errorf("%s pre-approves %s", id, banned)
			}
		}
		for _, want := range []string{"Bash(swamp issue:*)", "Bash(swamp auth:*)", "Bash(swamp repo:*)", "Bash(swamp workflow run:*)"} {
			if !strings.Contains(deny, want) {
				t.Errorf("%s does not deny %s", id, want)
			}
		}
	}
	joinAllow, joinDeny := allowAndDeny(claudeArgs(cfg, job{arm: Arm{Name: "candidate"}, task: task("join")}))
	// join runs nothing in the session, and never creates a shell behavior
	for _, want := range []string{"Bash(swamp behavior run:*)", "Bash(swamp behaviour run:*)", "Bash(swamp model method run:*)",
		"Bash(swamp behavior create command/shell:*)", "Bash(swamp behaviour create command/shell:*)", "Bash(swamp extension pull:*)"} {
		if !strings.Contains(joinDeny, want) {
			t.Errorf("join task does not deny %s", want)
		}
	}
	for _, banned := range []string{"/models/**", "Edit(./models/**)"} {
		if strings.Contains(joinAllow, banned) {
			t.Errorf("join task allows %s", banned)
		}
	}
	readAllow, readDeny := allowAndDeny(claudeArgs(cfg, job{arm: Arm{Name: "candidate"}, task: task("get")}))
	for _, want := range []string{"Bash(swamp behavior run tracker:*)", "Bash(swamp behaviour run tracker:*)"} {
		if !strings.Contains(readAllow, want) {
			t.Errorf("read task does not allow %s", want)
		}
	}
	for _, want := range []string{"Bash(swamp behavior create:*)", "Bash(swamp behaviour create:*)", "Bash(swamp extension pull:*)"} {
		if !strings.Contains(readDeny, want) {
			t.Errorf("read task does not deny %s", want)
		}
	}
	buildArgs := claudeArgs(cfg, job{arm: Arm{Name: "candidate"}, task: task("build")})
	_, buildDeny := allowAndDeny(buildArgs)
	for _, want := range []string{"Bash(swamp behavior run:*)", "Bash(swamp behaviour run:*)", "Bash(swamp model method run:*)"} {
		if !strings.Contains(buildDeny, want) {
			t.Errorf("build task does not deny %s", want)
		}
	}
	if !strings.Contains(strings.Join(buildArgs, " "), "--max-turns 8") {
		t.Error("build task is not capped")
	}
	extendAllow, extendDeny := allowAndDeny(claudeArgs(cfg, job{arm: Arm{Name: "candidate"}, task: task("extend")}))
	if !strings.Contains(extendAllow, "Edit(./extensions/**)") || strings.Contains(extendAllow, "Edit(./workflows/**)") {
		t.Errorf("extend may write only under extensions: %s", extendAllow)
	}
	for _, want := range []string{"Bash(swamp behavior run:*)", "Bash(swamp behavior create:*)", "Bash(swamp extension pull:*)"} {
		if !strings.Contains(extendDeny, want) {
			t.Errorf("extend task does not deny %s", want)
		}
	}
	fixture := t.TempDir()
	abs, _ := allowAndDeny(claudeArgs(cfg, job{arm: Arm{Name: "candidate"}, task: task("extend"), dir: fixture}))
	if !strings.Contains(abs, "Edit(/"+filepath.ToSlash(filepath.Join(fixture, "extensions"))+"/**)") {
		t.Errorf("extend lacks the absolute fixture rule: %s", abs)
	}
	wfAllow, _ := allowAndDeny(claudeArgs(cfg, job{arm: Arm{Name: "candidate"}, task: task("workflow")}))
	if !strings.Contains(wfAllow, "Edit(./workflows/**)") || strings.Contains(wfAllow, "Edit(./extensions/**)") {
		t.Errorf("workflow may write only under workflows: %s", wfAllow)
	}
	control := strings.Join(claudeArgs(cfg, job{arm: Arm{Name: ControlArm}, task: task("get")}), " ")
	if strings.Contains(control, "swamp") {
		t.Errorf("control args mention swamp: %s", control)
	}
}

func TestClaudeEnvStripsCloudCredentials(t *testing.T) {
	t.Setenv("AWS_SECRET_ACCESS_KEY", "secret")
	t.Setenv("GOOGLE_APPLICATION_CREDENTIALS", "/creds.json")
	t.Setenv("ANTHROPIC_API_KEY", "k")
	t.Setenv("PATH", "/usr/bin")
	env := strings.Join(claudeEnv(Arm{Name: ControlArm}, "/fx", "swamp"), "\n")
	for _, gone := range []string{"secret", "/creds.json", "ANTHROPIC_API_KEY="} {
		if strings.Contains(env, gone) {
			t.Errorf("env still carries %s", gone)
		}
	}
	for _, want := range []string{"AWS_SHARED_CREDENTIALS_FILE=" + os.DevNull, "AWS_CONFIG_FILE=" + os.DevNull, "CLOUDSDK_CONFIG=", "PATH=" + filepath.Join("/fx", "bin")} {
		if !strings.Contains(env, want) {
			t.Errorf("env lacks %s", want)
		}
	}
}

func TestCorrectRejectsAnErroredSession(t *testing.T) {
	o := Outcome{HasResult: true, IsError: true, Subtype: "error_max_turns", Answer: "session store Closed Fatima Zahra"}
	if Correct(DefaultTasks[0], o) {
		t.Fatal("a session that ended in error must not count as correct")
	}
}

func TestShellQuote(t *testing.T) {
	if got := shellQuote(`/a b/it's $HOME`); got != `'/a b/it'\''s $HOME'` {
		t.Fatalf("shellQuote = %s", got)
	}
}

func TestSelectTasks(t *testing.T) {
	got, unknown := SelectTasks([]string{"search", " get", "nope"})
	if len(got) != 2 || got[0].ID != "get" || got[1].ID != "search" || len(unknown) != 1 || unknown[0] != "nope" {
		t.Fatalf("got %v unknown %v", got, unknown)
	}
}

func TestFixtureIsEmbedded(t *testing.T) {
	for _, f := range []string{"fixture/tickets_behavior.ts", "fixture/tickets_data.ts", "fixture/tickets_cli.ts", "fixture/use-tickets-SKILL.md", "fixture/render_agent_files.ts"} {
		if _, err := fixtureFS.ReadFile(f); err != nil {
			t.Errorf("%s: %v", f, err)
		}
	}
}
