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

package app

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/swamp-club/swamp/tools/swamp-eval/internal/efficiency"
	"github.com/swamp-club/swamp/tools/swamp-eval/internal/providers"
	"github.com/swamp-club/swamp/tools/swamp-eval/internal/report"
)

type armFlags []efficiency.Arm

// Arm names become fixture and transcript path segments.
var armName = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

func (a *armFlags) String() string { return fmt.Sprint(*a) }

func (a *armFlags) Set(v string) error {
	name, checkout, ok := strings.Cut(v, "=")
	name = strings.TrimSpace(name)
	if !ok || name == "" || checkout == "" {
		return fmt.Errorf("want name=<swamp checkout>, got %q", v)
	}
	if !armName.MatchString(name) {
		return fmt.Errorf("arm name %q: use letters, digits, - and _", name)
	}
	if name == efficiency.ControlArm {
		return fmt.Errorf("%q is reserved for the tickets CLI arm", name)
	}
	for _, existing := range *a {
		if existing.Name == name {
			return fmt.Errorf("arm %q given twice", name)
		}
	}
	abs, err := filepath.Abs(checkout)
	if err != nil {
		return err
	}
	if _, err := os.Stat(filepath.Join(abs, "src", "domain", "repo", "repo_service.ts")); err != nil {
		return fmt.Errorf("%s is not a swamp checkout", abs)
	}
	*a = append(*a, efficiency.Arm{Name: name, Checkout: abs})
	return nil
}

func efficiencyCommand(ctx context.Context, args []string, env Env) int {
	fs := newFlagSet("efficiency", env)
	var arms armFlags
	fs.Var(&arms, "arm", "name=<swamp checkout> whose skill and instructions file to measure (repeatable)")
	control := fs.Bool("control", true, "add the tickets CLI control arm")
	tasksFlag := fs.String("tasks", "get,journals,list,search,build,extend,workflow", "comma list of tasks")
	// With 5 measured runs a task's baseline median moved by 2-3 turns between
	// batches; 10 holds it steady.
	reps := fs.Int("reps", 11, "reps per arm and task; rep 0 is a warm-up and is not counted")
	concurrency := fs.Int("concurrency", 4, "sessions run at once")
	model := fs.String("model", "claude-sonnet-5-5", "model passed to claude -p")
	out := fs.String("out", "", "results directory (default: <repo>/eval-results/efficiency-<time>)")
	workDir := fs.String("work-dir", os.TempDir(), "where fixtures are built; not under Claude Code's temp dir")
	swamp := fs.String("swamp", "swamp", "swamp binary that runs the fixture's behaviors")
	deno := fs.String("deno", "deno", "deno binary used to render arms and run the control CLI")
	claude := fs.String("claude", "claude", "claude binary")
	baseline := fs.String("baseline", "", "arm the candidate is judged against (default: the first --arm)")
	candidate := fs.String("candidate", "", "arm judged for acceptance (default: the second --arm)")
	timeout := fs.Duration("run-timeout", 15*time.Minute, "limit for one session")
	seed := fs.Int64("seed", 4890, "schedule shuffle seed")
	summary := fs.String("github-summary", "", "append the Markdown summary to this file")
	minTurns := fs.Float64("min-turn-reduction", efficiency.DefaultRules.MinTurnReduction, "acceptance: fraction by which the candidate's read turns must undercut the baseline's (0 = no higher)")
	minCost := fs.Float64("min-cost-reduction", efficiency.DefaultRules.MinCostReduction, "acceptance: fraction by which the candidate's read cost must undercut the baseline's")
	maxMedian := fs.Float64("max-median-turns", efficiency.DefaultRules.MaxMedianTurns, "acceptance: highest median turns allowed on any read task")
	positional, err := parseFlags(fs, args)
	if err != nil {
		if isHelp(err) {
			return ExitOK
		}
		return ExitUsage
	}
	if len(positional) > 0 {
		return errorf(env, "efficiency takes no positional arguments")
	}
	if len(arms) == 0 {
		return errorf(env, "give at least one --arm name=<swamp checkout>")
	}
	if *reps < 2 {
		return errorf(env, "--reps must be at least 2: rep 0 is a warm-up")
	}
	tasks, unknown := efficiency.SelectTasks(strings.Split(*tasksFlag, ","))
	if len(unknown) > 0 {
		return errorf(env, "unknown tasks: %s", strings.Join(unknown, ", "))
	}
	if *baseline == "" && len(arms) > 1 {
		*baseline = arms[0].Name
	}
	if *candidate == "" && len(arms) > 1 {
		*candidate = arms[1].Name
	}
	for _, n := range []string{*baseline, *candidate} {
		if n != "" && !hasArm(arms, n) {
			return errorf(env, "no --arm named %q", n)
		}
	}
	if *baseline != "" && *baseline == *candidate {
		return errorf(env, "--baseline and --candidate are both %q", *baseline)
	}
	if *baseline == "" || *candidate == "" {
		fmt.Fprintln(env.Stderr, "swamp-eval efficiency: no acceptance check: it needs a baseline and a candidate arm")
	}
	outDir := *out
	if outDir == "" {
		root, err := resolveRoot("", env)
		if err != nil {
			return errorf(env, "%v", err)
		}
		outDir = filepath.Join(root, "eval-results", "efficiency-"+env.Now().UTC().Format("20060102T150405Z"))
	}
	all := append([]efficiency.Arm(nil), arms...)
	if *control {
		all = append(all, efficiency.Arm{Name: efficiency.ControlArm})
	}
	fmt.Fprintf(env.Stderr, "swamp-eval efficiency: %d sessions into %s\n", len(efficiency.Schedule(all, tasks, *reps, *seed)), outDir)
	runs, err := efficiency.Execute(ctx, efficiency.Config{
		Arms: all, Tasks: tasks, Reps: *reps, Concurrency: *concurrency, Model: *model,
		OutDir: outDir, WorkDir: *workDir, Swamp: *swamp, Deno: *deno, Claude: *claude,
		Seed: *seed, RunTimeout: *timeout, Exec: providers.ExecRunner, Progress: env.Stderr,
	})
	if err != nil && len(runs) == 0 {
		return errorf(env, "%v", err)
	}
	if err != nil {
		fmt.Fprintf(env.Stderr, "swamp-eval efficiency: stopped after %d sessions: %v\n", len(runs), err)
	}
	cells := efficiency.Summarize(runs, 1)
	var acc *efficiency.Acceptance
	if *baseline != "" && *candidate != "" {
		a := efficiency.Accept(cells, *baseline, *candidate, efficiency.Rules{
			MaxMedianTurns: *maxMedian, MinTurnReduction: *minTurns, MinCostReduction: *minCost,
		})
		acc = &a
	}
	md := efficiency.Markdown(cells, acc)
	fmt.Fprint(env.Stdout, md)
	if err := os.WriteFile(filepath.Join(outDir, "summary.md"), []byte(md), 0o644); err != nil {
		return errorf(env, "write summary: %v", err)
	}
	if *summary != "" {
		if err := report.AppendFile(*summary, md); err != nil {
			return errorf(env, "write summary: %v", err)
		}
	}
	// Execute only returns an error with runs in hand when it was cancelled
	if err != nil {
		return ExitInterrupted
	}
	if acc != nil && !acc.Pass {
		return ExitThreshold
	}
	return ExitOK
}

func hasArm(arms []efficiency.Arm, name string) bool {
	for _, a := range arms {
		if a.Name == name {
			return true
		}
	}
	return false
}
