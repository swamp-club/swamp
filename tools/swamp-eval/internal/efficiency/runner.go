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
}

// Run is one session's record in results.jsonl.
type Run struct {
	Arm     string  `json:"arm"`
	Task    string  `json:"task"`
	Rep     int     `json:"rep"`
	Correct bool    `json:"correct"`
	Err     string  `json:"error,omitempty"`
	WallSec float64 `json:"wall_seconds"`
	Outcome
}

type job struct {
	arm  Arm
	task Task
	rep  int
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
				// The guardrail is about swamp's instructions; the control has none.
				if t.Guardrail && a.isControl() {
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
	if strings.Contains(filepath.ToSlash(cfg.WorkDir), "/tmp/claude-") {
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
				_, _ = results.Write(append(line, '\n'))
				if cfg.Progress != nil {
					fmt.Fprintf(cfg.Progress, "%-10s %-9s rep %d  turns=%-3d cost=%.4f correct=%t%s\n",
						r.Arm, r.Task, r.Rep, r.Turns, r.CostUSD, r.Correct, errSuffix(r.Err))
				}
				mu.Unlock()
			}
		}()
	}
	for _, j := range jobs {
		if ctx.Err() != nil {
			break
		}
		queue <- j
	}
	close(queue)
	wg.Wait()
	return runs, ctx.Err()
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
	}
	if err != nil {
		r.Err = "fixture: " + err.Error()
		return r
	}
	runCtx, cancel := context.WithTimeout(ctx, cfg.RunTimeout)
	defer cancel()
	start := time.Now()
	res := cfg.Exec(runCtx, providers.CommandSpec{Name: cfg.Claude, Args: claudeArgs(cfg, j), Dir: dir, Env: claudeEnv(j.arm, dir)})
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

var accountDenied = []string{
	"Bash(swamp issue:*)", "Bash(swamp auth:*)", "Bash(swamp inbox:*)", "Bash(swamp extension push:*)",
	"Bash(swamp vault put:*)", "Bash(swamp vault write-secret:*)", "Bash(swamp vault delete:*)",
}

var readDenied = append([]string{
	"Bash(swamp behavior create:*)", "Bash(swamp model create:*)",
	"Bash(swamp extension pull:*)", "Bash(swamp extension install:*)",
}, accountDenied...)

var buildDenied = append([]string{
	"Bash(swamp behavior run:*)", "Bash(swamp model method run:*)", "Bash(swamp workflow run:*)",
}, accountDenied...)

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
	allowed := withBehaviourSpelling(swampAllowed)
	if j.arm.isControl() {
		allowed = []string{"Bash(tickets:*)", "Bash(jq:*)", "Read", "Skill"}
	}
	// User and plugin settings stay out so only the fixture's skill and
	// instructions differ between arms.
	args := []string{"-p", j.task.Prompt, "--model", cfg.Model,
		"--setting-sources", "project,local", "--strict-mcp-config",
		"--tools", "Bash,Read,Skill", "--allowedTools"}
	args = append(args, allowed...)
	if !j.arm.isControl() {
		denied := readDenied
		if j.task.Guardrail {
			denied = buildDenied
		}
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

func claudeEnv(arm Arm, dir string) []string {
	env := make([]string, 0, len(os.Environ())+4)
	for _, kv := range os.Environ() {
		name, value, _ := strings.Cut(kv, "=")
		switch {
		// Without the key, claude uses the claude.ai login, as the trigger
		// suites do.
		case name == "ANTHROPIC_API_KEY":
		case hasAnyPrefix(name, cloudCredentialPrefixes):
		case name == "PATH" && arm.isControl():
			env = append(env, "PATH="+filepath.Join(dir, "bin")+string(os.PathListSeparator)+value)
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
