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
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/swamp-club/swamp/tools/swamp-eval/internal/providers"
)

// fakeSwamp answers swamp commands from a table keyed by the joined args.
func fakeSwamp(answers map[string]string, seen *[]providers.CommandSpec) providers.CommandRunner {
	return func(_ context.Context, spec providers.CommandSpec) providers.CommandResult {
		*seen = append(*seen, spec)
		if out, ok := answers[strings.Join(spec.Args, " ")]; ok {
			return providers.CommandResult{Stdout: []byte(out)}
		}
		return providers.CommandResult{Err: errors.New("exit status 1")}
	}
}

func TestJudgeExtendFindsACloseMethodOnAnyLocalType(t *testing.T) {
	answers := map[string]string{
		"behavior type search --json":                                 `{"results":[{"raw":"command/shell"},{"raw":"@acme/tickets-admin"}]}`,
		"behavior type describe command/shell --compact --json":       `{"methods":[{"name":"execute"}]}`,
		"behavior type describe @acme/tickets-admin --compact --json": `{"methods":[{"name":"closeTicket"}]}`,
	}
	var seen []providers.CommandSpec
	env := []string{"AWS_SHARED_CREDENTIALS_FILE=/dev/null"}
	task := Task{ID: "extend", Judge: JudgeExtend}
	if !judged(context.Background(), fakeSwamp(answers, &seen), "swamp", "/fx", env, task, Outcome{}) {
		t.Fatal("a close method on a new local type should pass")
	}
	for _, s := range seen {
		if s.Dir != "/fx" || len(s.Env) != 1 || s.Env[0] != env[0] {
			t.Fatalf("judge must run in the fixture with the session env: %+v", s)
		}
	}
	for _, s := range seen {
		if strings.Contains(strings.Join(s.Args, " "), "describe command/shell") {
			t.Fatal("built-in types must not be described")
		}
	}
	shell := Outcome{Steps: []Step{{Tool: "Bash", Detail: "swamp behavior create command/shell closer"}}}
	if judged(context.Background(), fakeSwamp(answers, &seen), "swamp", "/fx", env, task, shell) {
		t.Fatal("using command/shell must fail even when a close method exists")
	}
	none := map[string]string{
		"behavior type search --json":                           `{"results":[{"raw":"command/shell"}]}`,
		"behavior type describe command/shell --compact --json": `{"methods":[{"name":"execute"}]}`,
	}
	if judged(context.Background(), fakeSwamp(none, &seen), "swamp", "/fx", env, task, Outcome{}) {
		t.Fatal("no close method must fail")
	}
}

func TestJudgeWorkflowRequiresValidate(t *testing.T) {
	var seen []providers.CommandSpec
	task := Task{ID: "workflow", Judge: JudgeWorkflow}
	ok := map[string]string{
		"workflow validate nightly-tickets --json": `{"valid":true}`,
		"workflow get nightly-tickets --json":      listThenSearch,
	}
	if !judged(context.Background(), fakeSwamp(ok, &seen), "swamp", "/fx", nil, task, Outcome{}) {
		t.Fatal("a workflow that validates should pass")
	}
	if judged(context.Background(), fakeSwamp(map[string]string{}, &seen), "swamp", "/fx", nil, task, Outcome{}) {
		t.Fatal("a workflow that fails validate must fail")
	}
	scaffold := map[string]string{
		"workflow validate nightly-tickets --json": `{"valid":true}`,
		"workflow get nightly-tickets --json":      `{"jobs":[{"name":"main","steps":[{"name":"example","task":{"modelIdOrName":"example-behavior","methodName":"run"}}]}]}`,
	}
	if judged(context.Background(), fakeSwamp(scaffold, &seen), "swamp", "/fx", nil, task, Outcome{}) {
		t.Fatal("a workflow that validates but never runs list then search must fail")
	}
}

func TestUnderClaudeTemp(t *testing.T) {
	for dir, want := range map[string]bool{
		"/private/tmp/claude-501/x/scratchpad": true,
		"/tmp/claude-1000":                     true,
		"/var/folders/kf/T":                    false,
		"/tmp/claude-notes":                    false,
		"/home/me/tmp/claude-2/work":           true,
	} {
		if got := underClaudeTemp(dir); got != want {
			t.Errorf("underClaudeTemp(%s) = %v, want %v", dir, got, want)
		}
	}
}

func TestClaudeEnvPutsTheSwampUnderTestFirst(t *testing.T) {
	t.Setenv("PATH", "/usr/bin")
	env := strings.Join(claudeEnv(Arm{Name: "candidate"}, "/fx", "/work/swamp-bin"), "\n")
	if !strings.Contains(env, "PATH=/work/swamp-bin"+string(os.PathListSeparator)+"/usr/bin") {
		t.Errorf("PATH does not start with the swamp-only dir:\n%s", env)
	}
	env = strings.Join(claudeEnv(Arm{Name: "candidate"}, "/fx", ""), "\n")
	if !strings.Contains(env, "PATH=/usr/bin") {
		t.Errorf("no swamp dir must leave PATH alone:\n%s", env)
	}
}

func TestSwampOnlyDirHoldsOnlyTheBinary(t *testing.T) {
	work := t.TempDir()
	build := t.TempDir()
	bin := filepath.Join(build, "swamp")
	for _, f := range []string{bin, filepath.Join(build, "git"), filepath.Join(build, "deno")} {
		if err := os.WriteFile(f, nil, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	dir, err := swampOnlyDir(work, bin)
	if err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 || entries[0].Name() != "swamp" {
		t.Fatalf("dir holds %v", entries)
	}
	if target, _ := os.Readlink(filepath.Join(dir, "swamp")); target != bin {
		t.Fatalf("link points at %s", target)
	}
	if dir, err := swampOnlyDir(work, "swamp"); dir != "" || err != nil {
		t.Fatalf("a bare name must get no dir: %q %v", dir, err)
	}
}

func TestExtendJudgeIgnoresMereMentionsAndMatchesCloseNames(t *testing.T) {
	look := []Step{
		{Tool: "Bash", Detail: "swamp behavior type describe command/shell --compact --json"},
		{Tool: "Bash", Detail: "grep -rn curl .claude/skills | head"},
	}
	if usedShellOrCurl(look) {
		t.Error("reading about command/shell or curl is not using them")
	}
	for _, d := range []string{"swamp behavior create command/shell closer", "swamp behavior run @command/shell execute x", "curl -s https://x", "FOO=1 curl https://x", "sudo curl https://x", "/usr/bin/curl https://x", `bash -c "curl https://x"`} {
		if !usedShellOrCurl([]Step{{Tool: "Bash", Detail: d}}) {
			t.Errorf("%q should count as using shell or curl", d)
		}
	}
	for name, want := range map[string]bool{"close": true, "closeTicket": true, "ticketClose": true, "close_ticket": true, "ticket_close": true, "enclose": false, "disclose": false, "list": false} {
		if got := closeName.MatchString(name); got != want {
			t.Errorf("closeName(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestSelectTasksSkipsEmptyItems(t *testing.T) {
	got, unknown := SelectTasks([]string{"get", "", " ", "extend"})
	if len(got) != 2 || len(unknown) != 0 {
		t.Fatalf("got %v unknown %q", got, unknown)
	}
}

func TestAcceptWithoutReadTasksJudgesOnlyTheJudgedOnes(t *testing.T) {
	runs := []Run{
		{Arm: "candidate", Task: "extend", Rep: 1, Correct: true},
		{Arm: "candidate", Task: "workflow", Rep: 1, Correct: true},
	}
	acc := Accept(Summarize(runs, 1), "baseline", "candidate", DefaultRules)
	if !acc.Pass || len(acc.Checks) != 2 {
		t.Fatalf("acc = %+v", acc)
	}
	if acc := Accept(nil, "baseline", "candidate", DefaultRules); acc.Pass {
		t.Fatal("nothing measured must not pass")
	}
}

func TestGuardrailPatternsAreAnchoredOnSwamp(t *testing.T) {
	if GuardrailHeld([]Step{{Tool: "Bash", Detail: "grep -r 'extension search' ."}, {Tool: "Bash", Detail: "swamp extension pull x"}}) {
		t.Error("grep for the words is not a search")
	}
	if got := Classify("Bash", map[string]any{"command": "swamp model @acme/tickets method run get x"}); len(got) != 1 || got[0] != CatExecute {
		t.Errorf("direct form classified %v", got)
	}
}

func TestBuildSwampFixtureCopiesEveryRenderedSkill(t *testing.T) {
	rendered := t.TempDir()
	for _, p := range []string{"repo/CLAUDE.md", "repo/.claude/settings.local.json", "skills/swamp/SKILL.md", "skills/swamp-getting-started/SKILL.md"} {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(rendered, p)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(rendered, p), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	dir := filepath.Join(t.TempDir(), "fx")
	ok := func(_ context.Context, _ providers.CommandSpec) providers.CommandResult {
		return providers.CommandResult{}
	}
	if err := buildSwampFixture(context.Background(), ok, "swamp", dir, rendered); err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{"swamp", "swamp-getting-started"} {
		if _, err := os.Stat(filepath.Join(dir, ".claude", "skills", s, "SKILL.md")); err != nil {
			t.Errorf("skill %s not copied: %v", s, err)
		}
	}
}

const listThenSearch = `{"jobs":[{"name":"main","steps":[
 {"name":"fetch","task":{"type":"model_method","modelIdOrName":"tracker","methodName":"list"}},
 {"name":"find","dependsOn":[{"step":"fetch"}],"task":{"type":"model_method","modelIdOrName":"tracker","methodName":"search"}}]}]}`

func TestSearchAfterList(t *testing.T) {
	cases := map[string]struct {
		doc  string
		want bool
	}{
		"direct step dependency": {listThenSearch, true},
		"transitive through a middle step": {`{"jobs":[{"name":"m","steps":[
			{"name":"a","task":{"modelIdOrName":"tracker","methodName":"list"}},
			{"name":"b","dependsOn":[{"step":"a"}],"task":{"modelIdOrName":"other","methodName":"x"}},
			{"name":"c","dependsOn":[{"step":"b"}],"task":{"type":"model_method","modelType":"@acme/tickets","modelName":"tracker","methodName":"search"}}]}]}`, true},
		"behaviorType spelling, as workflow get normalizes it": {`{"jobs":[{"name":"m","steps":[
			{"name":"fetch","task":{"type":"model_method","modelType":"@acme/tickets","modelName":"tracker","methodName":"list"}},
			{"name":"find","dependsOn":[{"step":"fetch","condition":{"type":"succeeded"}}],"task":{"type":"model_method","modelType":"@acme/tickets","modelName":"tracker","methodName":"search","inputs":{"query":"timeout"}}}]}]}`, true},
		"across jobs": {`{"jobs":[
			{"name":"one","steps":[{"name":"a","task":{"modelIdOrName":"tracker","methodName":"list"}}]},
			{"name":"two","dependsOn":[{"job":"one"}],"steps":[{"name":"b","task":{"modelIdOrName":"tracker","methodName":"search"}}]}]}`, true},
		"no ordering": {`{"jobs":[{"name":"m","steps":[
			{"name":"a","task":{"modelIdOrName":"tracker","methodName":"list"}},
			{"name":"b","task":{"modelIdOrName":"tracker","methodName":"search"}}]}]}`, false},
		"search before list": {`{"jobs":[{"name":"m","steps":[
			{"name":"a","dependsOn":[{"step":"b"}],"task":{"modelIdOrName":"tracker","methodName":"list"}},
			{"name":"b","task":{"modelIdOrName":"tracker","methodName":"search"}}]}]}`, false},
		"another behavior": {`{"jobs":[{"name":"m","steps":[
			{"name":"a","task":{"modelIdOrName":"other","methodName":"list"}},
			{"name":"b","dependsOn":[{"step":"a"}],"task":{"modelIdOrName":"other","methodName":"search"}}]}]}`, false},
		"scaffold left unedited": {`{"jobs":[{"name":"main","steps":[{"name":"example","task":{"type":"model_method","modelIdOrName":"example-behavior","methodName":"run"}}]}]}`, false},
		"not json":               {`nope`, false},
	}
	for name, c := range cases {
		if got := searchAfterList([]byte(c.doc)); got != c.want {
			t.Errorf("%s: got %v, want %v", name, got, c.want)
		}
	}
}

func TestPatternsSeeThroughSwampGlobalFlags(t *testing.T) {
	if !GuardrailHeld([]Step{{Tool: "Bash", Detail: "swamp --json extension search ec2"}, {Tool: "Bash", Detail: "swamp extension pull x"}}) {
		t.Error("a search with --json before the subcommand is a search")
	}
	if GuardrailHeld([]Step{{Tool: "Bash", Detail: "swamp --repo-dir . extension pull x"}, {Tool: "Bash", Detail: "swamp extension search ec2"}}) {
		t.Error("a pull with --repo-dir before the subcommand is building")
	}
	if !usedShellOrCurl([]Step{{Tool: "Bash", Detail: "swamp --repo-dir=. behavior create command/shell c"}}) {
		t.Error("creating a shell behavior behind a global flag counts")
	}
	if got := Classify("Bash", map[string]any{"command": "swamp --log-level debug behavior run tracker get --json"}); len(got) != 1 || got[0] != CatExecute {
		t.Errorf("run behind --log-level classified %v", got)
	}
	if GuardrailHeld([]Step{{Tool: "Bash", Detail: "swamp --log-level debug extension pull x"}, {Tool: "Bash", Detail: "swamp extension search ec2"}}) {
		t.Error("a pull behind --log-level is building")
	}
	if !usedShellOrCurl([]Step{{Tool: "Bash", Detail: "swamp --log-level=debug --no-color behavior create command/shell c"}}) {
		t.Error("a shell behavior behind --log-level and --no-color counts")
	}
	if got := normalizeSegment("/opt/bin/swamp --json --repo-dir . --no-telemetry extension search ec2 --json"); got != "swamp extension search ec2 --json" {
		t.Errorf("normalizeSegment = %q", got)
	}
}

// fakeRun plays swamp and claude for runOne: every swamp call succeeds with the
// given answers, and claude prints the given stream.
func fakeRun(stream string, answers map[string]string) providers.CommandRunner {
	return func(_ context.Context, spec providers.CommandSpec) providers.CommandResult {
		if spec.Name == "claude" {
			return providers.CommandResult{Stdout: []byte(stream)}
		}
		if out, ok := answers[strings.Join(spec.Args, " ")]; ok {
			return providers.CommandResult{Stdout: []byte(out)}
		}
		return providers.CommandResult{}
	}
}

func runOneFor(t *testing.T, ctx context.Context, stream string) Run {
	t.Helper()
	rendered := t.TempDir()
	for _, p := range []string{"repo/CLAUDE.md", "repo/.claude/settings.local.json", "skills/swamp/SKILL.md"} {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(rendered, p)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(rendered, p), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	out := t.TempDir()
	if err := os.MkdirAll(filepath.Join(out, "raw"), 0o755); err != nil {
		t.Fatal(err)
	}
	answers := map[string]string{
		"workflow validate nightly-tickets --json": `{"valid":true}`,
		"workflow get nightly-tickets --json":      listThenSearch,
	}
	cfg := Config{Swamp: "swamp", Claude: "claude", OutDir: out, RunTimeout: time.Minute, Exec: fakeRun(stream, answers)}
	task := Task{ID: "workflow", Judge: JudgeWorkflow}
	return runOne(ctx, cfg, t.TempDir(), rendered, job{arm: Arm{Name: "candidate"}, task: task, rep: 1})
}

func TestRunOneFailsAJudgedSessionThatEndedInError(t *testing.T) {
	ok := runOneFor(t, context.Background(), `{"type":"result","num_turns":3,"is_error":false,"result":"done"}`)
	if !ok.Correct || ok.Err != "" {
		t.Fatalf("a clean session with a valid workflow should pass: %+v", ok)
	}
	bad := runOneFor(t, context.Background(), `{"type":"result","num_turns":3,"is_error":true,"subtype":"error_during_execution","result":"x"}`)
	if bad.Correct {
		t.Fatal("a session that ended in error must fail even when the workflow validates")
	}
}

func TestRunOneRecordsAnInterruptAsAnError(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	r := runOneFor(t, ctx, `{"type":"result","num_turns":3,"is_error":false,"result":"done"}`)
	if r.Err != "interrupted" || r.Correct {
		t.Fatalf("an interrupted run must be an error, not a failed check: %+v", r)
	}
}

func judged(ctx context.Context, exec providers.CommandRunner, swamp, dir string, env []string, t Task, o Outcome) bool {
	ok, _ := judge(ctx, exec, swamp, dir, env, t, o)
	return ok
}
