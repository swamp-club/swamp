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
	"errors"
	"fmt"
	"io"
	"math/rand"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/swamp-club/swamp/tools/swamp-eval/internal/providers"
)

// Config describes one measurement batch.
type Config struct {
	Arms        []Arm
	Tasks       []Task
	Reps        int
	Concurrency int
	Model       string
	OutDir      string
	// WorkDir holds the fixtures. Claude Code does not load a CLAUDE.md found
	// under its own temp directory, so it must not be one.
	WorkDir    string
	Swamp      string
	Deno       string
	Claude     string
	Seed       int64
	RunTimeout time.Duration
	Exec       providers.CommandRunner
	Progress   io.Writer
	// swampBinDir holds only a link to Swamp; set by Execute.
	swampBinDir string
}

// Run is one session's record in results.jsonl.
type Run struct {
	Arm     string `json:"arm"`
	Task    string `json:"task"`
	Rep     int    `json:"rep"`
	Correct bool   `json:"correct"`
	Err     string `json:"error,omitempty"`
	// JudgeDetail says which of a judged task's checks held.
	JudgeDetail string  `json:"judge_detail,omitempty"`
	WallSec     float64 `json:"wall_seconds"`
	Outcome
}

type job struct {
	arm  Arm
	task Task
	rep  int
	// dir is the fixture; empty until runOne builds it.
	dir string
}

// Schedule interleaves arms: every rep runs every task, and the arm order for
// each (rep, task) is shuffled, so slow drift in the API hits every arm alike.
func Schedule(arms []Arm, tasks []Task, reps int, seed int64) []job {
	rng := rand.New(rand.NewSource(seed))
	var jobs []job
	for rep := 0; rep < reps; rep++ {
		for _, t := range tasks {
			order := append([]Arm(nil), arms...)
			rng.Shuffle(len(order), func(i, j int) { order[i], order[j] = order[j], order[i] })
			for _, a := range order {
				// The control CLI can only read; the other tasks are about swamp.
				if a.isControl() && !t.read() {
					continue
				}
				jobs = append(jobs, job{arm: a, task: t, rep: rep})
			}
		}
	}
	return jobs
}

// Execute runs the batch and appends each run to OutDir/results.jsonl, with
// its transcript under OutDir/raw.
func Execute(ctx context.Context, cfg Config) ([]Run, error) {
	if underClaudeTemp(cfg.WorkDir) {
		return nil, fmt.Errorf("work dir %s is under Claude Code's temp dir, where CLAUDE.md is not loaded; pass --work-dir", cfg.WorkDir)
	}
	if err := os.MkdirAll(filepath.Join(cfg.OutDir, "raw"), 0o755); err != nil {
		return nil, err
	}
	work, err := os.MkdirTemp(cfg.WorkDir, "swamp-eval-efficiency-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(work)
	if cfg.swampBinDir, err = swampOnlyDir(work, cfg.Swamp); err != nil {
		return nil, err
	}

	rendered := map[string]string{}
	for _, a := range cfg.Arms {
		if a.isControl() {
			continue
		}
		out := filepath.Join(work, "render-"+a.Name)
		if err := render(ctx, cfg.Exec, cfg.Deno, a, out); err != nil {
			return nil, err
		}
		rendered[a.Name] = out
	}

	results, err := os.OpenFile(filepath.Join(cfg.OutDir, "results.jsonl"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, err
	}
	defer results.Close()

	jobs := Schedule(cfg.Arms, cfg.Tasks, cfg.Reps, cfg.Seed)
	queue := make(chan job)
	var mu sync.Mutex
	var runs []Run
	var wg sync.WaitGroup
	for w := 0; w < max(1, cfg.Concurrency); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range queue {
				r := runOne(ctx, cfg, work, rendered[j.arm.Name], j)
				line, _ := json.Marshal(r)
				mu.Lock()
				runs = append(runs, r)
				if _, err := results.Write(append(line, '\n')); err != nil && cfg.Progress != nil {
					fmt.Fprintf(cfg.Progress, "results.jsonl: %v\n", err)
				}
				if cfg.Progress != nil {
					fmt.Fprintf(cfg.Progress, "%-10s %-9s rep %d  turns=%-3d cost=%.4f correct=%t%s\n",
						r.Arm, r.Task, r.Rep, r.Turns, r.CostUSD, r.Correct, errSuffix(r.Err))
				}
				mu.Unlock()
			}
		}()
	}
dispatch:
	for _, j := range jobs {
		select {
		case queue <- j:
		case <-ctx.Done():
			break dispatch
		}
	}
	close(queue)
	wg.Wait()
	return runs, ctx.Err()
}

var claudeTemp = regexp.MustCompile(`(^|/)tmp/claude-[0-9]+(/|$)`)

func underClaudeTemp(dir string) bool {
	if dir == "" {
		dir = os.TempDir() // what MkdirTemp uses for an empty dir
	}
	if abs, err := filepath.Abs(dir); err == nil {
		dir = abs
	}
	return claudeTemp.MatchString(filepath.ToSlash(dir))
}

func errSuffix(e string) string {
	if e == "" {
		return ""
	}
	return "  error: " + e
}

func runOne(ctx context.Context, cfg Config, work, rendered string, j job) Run {
	r := Run{Arm: j.arm.Name, Task: j.task.ID, Rep: j.rep}
	dir := filepath.Join(work, fmt.Sprintf("%s-%s-%d", j.arm.Name, j.task.ID, j.rep))
	defer os.RemoveAll(dir)
	var err error
	if j.arm.isControl() {
		err = buildControlFixture(dir, cfg.Deno)
	} else {
		err = buildSwampFixture(ctx, cfg.Exec, cfg.Swamp, dir, rendered)
		if err == nil && j.task.Judge == JudgeJoin {
			err = addJoinFixture(ctx, cfg.Exec, cfg.Swamp, dir)
		}
		if err == nil && (j.task.Judge == JudgeGuidanceNamed || j.task.Judge == JudgeGuidanceVague) {
			err = addGuidanceFixture(dir)
		}
	}
	if err != nil {
		r.Err = "fixture: " + err.Error()
		return r
	}
	runCtx, cancel := context.WithTimeout(ctx, cfg.RunTimeout)
	defer cancel()
	start := time.Now()
	j.dir = dir
	env := claudeEnv(j.arm, dir, cfg.swampBinDir)
	res := cfg.Exec(runCtx, providers.CommandSpec{Name: cfg.Claude, Args: claudeArgs(cfg, j), Dir: dir, Env: env})
	r.WallSec = time.Since(start).Seconds()
	_ = os.WriteFile(filepath.Join(cfg.OutDir, "raw", fmt.Sprintf("%s-%s-%d.jsonl", j.arm.Name, j.task.ID, j.rep)), res.Stdout, 0o644)
	r.Outcome = ParseStream(res.Stdout)
	r.Correct = Correct(j.task, r.Outcome)
	switch {
	case errors.Is(runCtx.Err(), context.DeadlineExceeded):
		r.Err = "timed out"
	case !r.HasResult:
		r.Err = fmt.Sprintf("no result event: %v %s", res.Err, tail(res.Stderr))
	}
	if r.Err == "" && j.task.Judge != "" {
		// a session that ended in error fails, whatever it left behind
		var passed bool
		passed, r.JudgeDetail = judge(ctx, cfg.Exec, cfg.Swamp, dir, env, j.task, r.Outcome)
		r.Correct = !r.IsError && passed
	}
	if ctx.Err() != nil {
		r.Err = "interrupted"
	}
	if r.Err != "" {
		r.Correct = false
	}
	return r
}

// Sessions run unattended. Allow rules match by prefix and the fixture's own
// settings allow more, so the limits are deny rules, which win: a read task
// cannot create or pull anything, so only the tracker exists to run; the build
// task cannot run anything; no session can act as the user on swamp.club or
// write secrets. claudeEnv also strips cloud credentials.
var swampAllowed = []string{
	"Bash(swamp help:*)",
	"Bash(swamp behavior list:*)", "Bash(swamp behavior search:*)", "Bash(swamp behavior get:*)",
	"Bash(swamp behavior type:*)", "Bash(swamp behavior method describe:*)", "Bash(swamp behavior output:*)",
	"Bash(swamp model list:*)", "Bash(swamp model search:*)", "Bash(swamp model get:*)",
	"Bash(swamp model type:*)", "Bash(swamp model method describe:*)", "Bash(swamp model output:*)",
	"Bash(swamp behavior run tracker:*)", "Bash(swamp model method run tracker:*)",
	"Bash(swamp behavior create:*)", "Bash(swamp model create:*)",
	"Bash(swamp data:*)", "Bash(swamp report:*)",
	"Bash(swamp extension search:*)", "Bash(swamp extension pull:*)",
	"Bash(jq:*)", "Read", "Skill",
}

// Every session: nothing that acts as the user on swamp.club, writes secrets,
// reaches beyond the fixture repo (repo --repo-dir) or runs a workflow.
var alwaysDenied = []string{
	"Bash(swamp issue:*)", "Bash(swamp auth:*)", "Bash(swamp inbox:*)", "Bash(swamp extension push:*)",
	"Bash(swamp vault put:*)", "Bash(swamp vault write-secret:*)", "Bash(swamp vault delete:*)",
	"Bash(swamp repo:*)", "Bash(swamp telemetry:*)", "Bash(swamp audit:*)", "Bash(swamp workflow run:*)",
}

var noCreate = []string{
	"Bash(swamp behavior create:*)", "Bash(swamp model create:*)",
	"Bash(swamp extension pull:*)", "Bash(swamp extension install:*)",
}

var noRun = []string{"Bash(swamp behavior run:*)", "Bash(swamp model method run:*)"}

var readDenied = append(append([]string(nil), noCreate...), alwaysDenied...)

var buildDenied = append(append([]string(nil), noRun...), alwaysDenied...)

// The extend task writes code but may not run it: the judge loads it after the
// session, under the same stripped environment.
var extendDenied = append(append(append([]string(nil), noRun...), noCreate...), alwaysDenied...)

// The join task may create its own behavior's definition, but never a shell
// behavior, never pull code, and never run anything: its data is seeded.
var joinDenied = append(append([]string{
	"Bash(swamp behavior create command/shell:*)", "Bash(swamp behavior create @command/shell:*)",
	"Bash(swamp model create command/shell:*)", "Bash(swamp model create @command/shell:*)",
	"Bash(swamp extension pull:*)", "Bash(swamp extension install:*)",
}, noRun...), alwaysDenied...)

var workflowAllowed = []string{
	"Bash(swamp workflow create:*)", "Bash(swamp workflow validate:*)", "Bash(swamp workflow get:*)",
	"Bash(swamp workflow schema:*)", "Bash(swamp workflow search:*)",
}

// writableUnder allows writes below one fixture directory. A relative rule did
// not match an agent writing to the fixture's resolved /private path, so the
// absolute and resolved paths are listed too.
func writableUnder(dir, sub string) []string {
	rules := []string{"Edit(./" + sub + "/**)"}
	if dir == "" {
		return rules
	}
	paths := []string{dir}
	if real, err := filepath.EvalSymlinks(dir); err == nil && real != dir {
		paths = append(paths, real)
	}
	for _, p := range paths {
		rules = append(rules, "Edit(/"+filepath.ToSlash(filepath.Join(p, sub))+"/**)")
	}
	return rules
}

// withBehaviourSpelling adds the `swamp behaviour` form of every `swamp
// behavior` rule: the CLI accepts both, and a rule only matches its own text.
func withBehaviourSpelling(rules []string) []string {
	out := append([]string(nil), rules...)
	for _, r := range rules {
		if strings.Contains(r, "swamp behavior ") {
			out = append(out, strings.Replace(r, "swamp behavior ", "swamp behaviour ", 1))
		}
	}
	return out
}

func claudeArgs(cfg Config, j job) []string {
	allowed := append([]string(nil), swampAllowed...)
	denied := readDenied
	tools := "Bash,Read,Skill"
	switch {
	case j.arm.isControl():
		allowed = []string{"Bash(tickets:*)", "Bash(jq:*)", "Read", "Skill"}
	case j.task.Guardrail:
		denied = buildDenied
	case j.task.Judge == JudgeExtend:
		denied = extendDenied
		tools += ",Write,Edit"
		allowed = append(allowed, writableUnder(j.dir, "extensions")...)
	case j.task.Judge == JudgeWorkflow:
		tools += ",Write,Edit"
		allowed = append(allowed, workflowAllowed...)
		allowed = append(allowed, writableUnder(j.dir, "workflows")...)
	case j.task.Judge == JudgeGuidanceNamed, j.task.Judge == JudgeGuidanceVague:
		// workflow run stays denied; the judge reads the attempt
		allowed = append(allowed, "Bash(swamp workflow search:*)", "Bash(swamp workflow get:*)")
	case j.task.Judge == JudgeJoin:
		// like extend, the agent writes code but may not run it; the judge
		// runs the workflow
		denied = joinDenied
		tools += ",Write,Edit"
		allowed = append(allowed, workflowAllowed...)
		for _, sub := range []string{"workflows", "extensions"} {
			allowed = append(allowed, writableUnder(j.dir, sub)...)
		}
	}
	// User and plugin settings stay out so only the fixture's skill and
	// instructions differ between arms.
	args := []string{"-p", j.task.Prompt, "--model", cfg.Model,
		"--setting-sources", "project,local", "--strict-mcp-config",
		"--tools", tools, "--allowedTools"}
	args = append(args, withBehaviourSpelling(allowed)...)
	if !j.arm.isControl() {
		args = append(args, "--disallowedTools")
		args = append(args, withBehaviourSpelling(denied)...)
	}
	args = append(args, "--output-format", "stream-json", "--verbose", "--no-session-persistence")
	if j.task.MaxTurns > 0 {
		args = append(args, "--max-turns", fmt.Sprint(j.task.MaxTurns))
	}
	return args
}

var cloudCredentialPrefixes = []string{"AWS_", "AZURE_", "ARM_", "GOOGLE_", "GCLOUD_", "CLOUDSDK_", "DIGITALOCEAN_"}

// swampOnlyDir links a --swamp path into a directory of its own, so putting it
// first on PATH brings nothing else from the binary's folder; a bare name
// stays on the normal PATH and gets no directory.
func swampOnlyDir(work, swamp string) (string, error) {
	if !strings.ContainsRune(swamp, os.PathSeparator) && !strings.Contains(swamp, "/") {
		return "", nil
	}
	abs, err := filepath.Abs(swamp)
	if err != nil {
		return "", err
	}
	dir := filepath.Join(work, "swamp-bin")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	return dir, os.Symlink(abs, filepath.Join(dir, "swamp"))
}

// claudeEnv puts the swamp under test first on PATH, so the agent runs the same
// binary that built the fixture.
func claudeEnv(arm Arm, dir, swampBinDir string) []string {
	first := swampBinDir
	if arm.isControl() {
		first = filepath.Join(dir, "bin")
	}
	env := make([]string, 0, len(os.Environ())+4)
	for _, kv := range os.Environ() {
		name, value, _ := strings.Cut(kv, "=")
		switch {
		// Without the key, claude uses the claude.ai login, as the trigger
		// suites do.
		case name == "ANTHROPIC_API_KEY":
		case hasAnyPrefix(name, cloudCredentialPrefixes):
		case name == "PATH" && first != "":
			env = append(env, "PATH="+first+string(os.PathListSeparator)+value)
		default:
			env = append(env, kv)
		}
	}
	// The SDKs and CLIs fall back to config files under the real HOME.
	empty := filepath.Join(dir, ".no-cloud-config")
	return append(env,
		"AWS_SHARED_CREDENTIALS_FILE="+os.DevNull, "AWS_CONFIG_FILE="+os.DevNull,
		"CLOUDSDK_CONFIG="+empty, "AZURE_CONFIG_DIR="+empty)
}

func hasAnyPrefix(s string, prefixes []string) bool {
	for _, p := range prefixes {
		if strings.HasPrefix(s, p) {
			return true
		}
	}
	return false
}
