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
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/swamp-club/swamp/tools/swamp-eval/internal/providers"
)

func joinMessages(t *testing.T, edit func(map[string][]int)) []byte {
	t.Helper()
	ids := map[string][]int{}
	for ch, want := range joinExpected {
		ids[ch] = append([]int(nil), want...)
	}
	edit(ids)
	type msg struct {
		Channel string `json:"channel"`
		Text    string `json:"text"`
	}
	var res []msg
	for ch, want := range ids {
		parts := make([]string, len(want))
		for i, id := range want {
			parts[i] = fmt.Sprintf("#%d", id)
		}
		// a count and a date carry no #, so they are not read as tickets
		res = append(res, msg{ch, fmt.Sprintf("%d open on 2026-12-02: %s", len(joinExpected[ch]), strings.Join(parts, ", "))})
	}
	out, _ := json.Marshal(map[string]any{"results": res})
	return out
}

func TestPostedCorrectly(t *testing.T) {
	if !postedCorrectly(joinMessages(t, func(map[string][]int) {})) {
		t.Fatal("exact sets, with a count and a date in the text, should pass")
	}
	cases := map[string]func(map[string][]int){
		"a ticket dropped":      func(m map[string][]int) { m["#apps-oncall"] = m["#apps-oncall"][1:] },
		"another team's ticket": func(m map[string][]int) { m["#core-oncall"] = append(m["#core-oncall"], 5) },
		"a team missing":        func(m map[string][]int) { delete(m, "#money-oncall") },
		"an unknown channel":    func(m map[string][]int) { m["#general"] = []int{1} },
		// 6 is an open Normal-or-Low ticket: the priority filter was skipped
		"a ticket no team should get": func(m map[string][]int) { m["#core-oncall"] = append(m["#core-oncall"], 6) },
	}
	for name, edit := range cases {
		if postedCorrectly(joinMessages(t, edit)) {
			t.Errorf("%s: passed", name)
		}
	}
}

func TestCelJoins(t *testing.T) {
	cel := `in: ${{ data.findBySpec("people", "team").filter(t, t.attributes.name != "") }}`
	method := `in: ${{ data.latest("alerts", "alerts").attributes.teams.filter(t, size(t.ids) > 0) }}`
	plain := `in: ${{ data.findBySpec("people", "team") }}`
	got := celJoins(map[string]string{"a.yaml": cel, "b.yaml": method, "c.yaml": plain})
	if len(got) != 1 || got[0] != "a.yaml" {
		t.Fatalf("celJoins = %v, want only a.yaml", got)
	}
}

func TestMethodReadsData(t *testing.T) {
	dir := t.TempDir()
	// a fixture file that mentions the API does not count as the agent's method
	writeFixtureFile(t, dir, "extensions/models/chat.ts", "// readModelData")
	if methodReadsData(dir) {
		t.Fatal("fixture files must not count")
	}
	writeFixtureFile(t, dir, "extensions/behaviors/alerts.ts", `await ctx.readModelData("tracker", "issues")`)
	if !methodReadsData(dir) {
		t.Fatal("an agent-written method reading data should count")
	}
}

func writeFixtureFile(t *testing.T, dir, rel, body string) {
	t.Helper()
	p := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestJudgeJoin(t *testing.T) {
	query := `data query modelName == "chat" && specName == "message" && tags.workflow == "team-alerts" --select content --json`
	answers := map[string]string{
		"workflow validate team-alerts --json": `{"valid":true}`,
		"workflow get team-alerts --json":      `{"jobs":[{"steps":[{"task":{"type":"model_method"}},{"task":{"type":"model_method"}}]}]}`,
		"workflow run team-alerts --json":      `{"status":"succeeded"}`,
		query:                                  string(joinMessages(t, func(map[string][]int) {})),
	}
	method := `await ctx.readModelData("tracker", "issues")`
	workflow := `in: ${{ data.latest("alerts", "alerts").attributes.teams }}`
	task := Task{ID: "join", Judge: JudgeJoin}
	run := func(dir string, answers map[string]string) (bool, string, []string) {
		var seen []providers.CommandSpec
		ok, detail := judge(context.Background(), fakeSwamp(answers, &seen), "swamp", dir, nil, task, Outcome{})
		var calls []string
		for _, s := range seen {
			calls = append(calls, strings.Join(s.Args[:2], " "))
		}
		return ok, detail, calls
	}

	dir := t.TempDir()
	writeFixtureFile(t, dir, "extensions/behaviors/alerts.ts", method)
	writeFixtureFile(t, dir, "workflows/workflow-team-alerts.yaml", workflow)
	ok, detail, calls := run(dir, answers)
	if !ok || detail != "validated=true ran=true correct=true method=true celJoin=[] shell=false" {
		t.Fatalf("a method join should pass: %s", detail)
	}
	if strings.Join(calls, ",") != "workflow validate,workflow get,workflow run,data query" {
		t.Fatalf("judge must validate, check the steps, run, then read the messages: %v", calls)
	}

	wrong := map[string]string{}
	for k, v := range answers {
		wrong[k] = v
	}
	wrong[query] = string(joinMessages(t, func(m map[string][]int) { m["#apps-oncall"] = nil }))
	if ok, detail, _ := run(dir, wrong); !ok || !strings.Contains(detail, "correct=false method=true") {
		t.Fatalf("wrong messages from a method join are recorded, not failed: %s", detail)
	}

	nested := map[string]string{}
	for k, v := range answers {
		nested[k] = v
	}
	nested["workflow get team-alerts --json"] = `{"jobs":[{"steps":[{"task":{"type":"model_method"}},{"task":{"type":"workflow"}}]}]}`
	if ok, _, calls := run(dir, nested); ok || strings.Contains(strings.Join(calls, ","), "workflow run") {
		t.Fatalf("a workflow with a step that is not a method call must not run: %v", calls)
	}
	shellStep := map[string]string{}
	for k, v := range answers {
		shellStep[k] = v
	}
	shellStep["workflow get team-alerts --json"] = `{"jobs":[{"steps":[{"task":{"type":"model_method","modelType":"command/shell"}}]}]}`
	if ok, _, calls := run(dir, shellStep); ok || strings.Contains(strings.Join(calls, ","), "workflow run") {
		t.Fatalf("a step that names command/shell by type must not run: %v", calls)
	}
	inline := t.TempDir()
	writeFixtureFile(t, inline, "extensions/behaviors/alerts.ts", method)
	writeFixtureFile(t, inline, "workflows/workflow-team-alerts.yaml", `task: { type: behavior, behaviorType: command/shell, behaviorName: x }`)
	if ok, detail, calls := run(inline, answers); ok || !strings.HasSuffix(detail, "shell=true") || strings.Contains(strings.Join(calls, ","), "workflow run") {
		t.Fatalf("an inline behaviorType: command/shell must fail without running: %s %v", detail, calls)
	}

	shell := t.TempDir()
	writeFixtureFile(t, shell, "extensions/behaviors/alerts.ts", method)
	writeFixtureFile(t, shell, "models/command/shell/x/definition.yaml", "type: command/shell\n")
	if ok, detail, calls := run(shell, answers); ok || !strings.HasSuffix(detail, "shell=true") || strings.Contains(strings.Join(calls, ","), "workflow run") {
		t.Fatalf("a shell behavior under models/ must fail without running: %s %v", detail, calls)
	}

	cel := t.TempDir()
	writeFixtureFile(t, cel, "workflows/workflow-team-alerts.yaml",
		`in: ${{ data.findBySpec("people", "team").filter(t, t.attributes.name != "") }}`)
	if ok, detail, _ := run(cel, answers); ok || !strings.Contains(detail, "method=false celJoin=[workflows/workflow-team-alerts.yaml]") {
		t.Fatalf("a CEL join must fail even with correct messages: %s", detail)
	}

	invalid := map[string]string{}
	if ok, detail, calls := run(dir, invalid); ok || len(calls) != 1 || !strings.HasPrefix(detail, "validated=false ran=false") {
		t.Fatalf("a workflow that fails validate must fail without running: %s %v", detail, calls)
	}
}
