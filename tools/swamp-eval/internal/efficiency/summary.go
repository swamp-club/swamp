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
	"fmt"
	"sort"
	"strings"
)

// Cell aggregates one arm's measured runs of one task.
type Cell struct {
	Arm         string
	Task        string
	N           int
	Correct     int
	Errors      int
	MedianTurns float64
	MinTurns    int
	MaxTurns    int
	MedianCost  float64
	// CallsPerRun is the mean number of tool calls carrying each category.
	CallsPerRun map[string]float64
}

// Summarize drops the warm-up reps (rep < warmup) and aggregates the rest.
func Summarize(runs []Run, warmup int) []Cell {
	groups := map[[2]string][]Run{}
	var keys [][2]string
	for _, r := range runs {
		if r.Rep < warmup {
			continue
		}
		k := [2]string{r.Arm, r.Task}
		if _, ok := groups[k]; !ok {
			keys = append(keys, k)
		}
		groups[k] = append(groups[k], r)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i][0] != keys[j][0] {
			return armOrder(keys[i][0]) < armOrder(keys[j][0]) || (armOrder(keys[i][0]) == armOrder(keys[j][0]) && keys[i][0] < keys[j][0])
		}
		return taskOrder(keys[i][1]) < taskOrder(keys[j][1])
	})
	cells := make([]Cell, 0, len(keys))
	for _, k := range keys {
		rs := groups[k]
		c := Cell{Arm: k[0], Task: k[1], N: len(rs), CallsPerRun: map[string]float64{}}
		var turns, costs []float64
		for _, r := range rs {
			if r.Correct {
				c.Correct++
			}
			// An errored run has no real turn count or cost; it is reported in
			// Errors and fails correctness instead.
			if r.Err != "" {
				c.Errors++
				continue
			}
			turns = append(turns, float64(r.Turns))
			costs = append(costs, r.CostUSD)
			if len(turns) == 1 || r.Turns < c.MinTurns {
				c.MinTurns = r.Turns
			}
			if r.Turns > c.MaxTurns {
				c.MaxTurns = r.Turns
			}
			for _, s := range r.Steps {
				for _, cat := range s.Categories {
					c.CallsPerRun[cat]++
				}
			}
		}
		for cat := range c.CallsPerRun {
			c.CallsPerRun[cat] /= float64(len(turns))
		}
		c.MedianTurns, c.MedianCost = median(turns), median(costs)
		cells = append(cells, c)
	}
	return cells
}

func armOrder(a string) int {
	if a == ControlArm {
		return 1
	}
	return 0
}

func taskOrder(t string) int {
	for i, d := range DefaultTasks {
		if d.ID == t {
			return i
		}
	}
	return len(DefaultTasks)
}

func median(xs []float64) float64 {
	if len(xs) == 0 {
		return 0
	}
	s := append([]float64(nil), xs...)
	sort.Float64s(s)
	if len(s)%2 == 1 {
		return s[len(s)/2]
	}
	return (s[len(s)/2-1] + s[len(s)/2]) / 2
}

// Totals sums an arm's per-task medians over the read tasks it ran.
type Totals struct {
	Turns float64
	Cost  float64
	Tasks int
}

func ReadTotals(cells []Cell) map[string]Totals {
	out := map[string]Totals{}
	for _, c := range cells {
		if !isRead(c.Task) {
			continue
		}
		t := out[c.Arm]
		t.Turns += c.MedianTurns
		t.Cost += c.MedianCost
		t.Tasks++
		out[c.Arm] = t
	}
	return out
}

// isJudged reports whether a task passes on a check other than its answer
// (the guardrail, extend, workflow).
func isJudged(task string) bool {
	for _, t := range DefaultTasks {
		if t.ID == task {
			return !t.read()
		}
	}
	return false
}

func isRead(task string) bool {
	for _, id := range ReadTaskIDs {
		if id == task {
			return true
		}
	}
	return false
}

// Rules are the acceptance thresholds for a candidate against a baseline from
// the same batch; comparing within a batch cancels drift between batches.
type Rules struct {
	MaxMedianTurns   float64
	MinTurnReduction float64
	MinCostReduction float64
}

var DefaultRules = Rules{MaxMedianTurns: 6, MinTurnReduction: 0.30, MinCostReduction: 0.20}

type Check struct {
	Name   string
	Pass   bool
	Detail string
}

type Acceptance struct {
	Baseline  string
	Candidate string
	Checks    []Check
	Pass      bool
}

// Accept judges the candidate arm against the baseline arm.
func Accept(cells []Cell, baseline, candidate string, rules Rules) Acceptance {
	acc := Acceptance{Baseline: baseline, Candidate: candidate, Pass: true}
	add := func(name string, pass bool, detail string) {
		acc.Checks = append(acc.Checks, Check{Name: name, Pass: pass, Detail: detail})
		acc.Pass = acc.Pass && pass
	}
	var reads, guards []Cell
	for _, c := range cells {
		if c.Arm != candidate {
			continue
		}
		if isRead(c.Task) {
			reads = append(reads, c)
		} else if isJudged(c.Task) {
			guards = append(guards, c)
		}
	}
	if len(reads) > 0 {
		acceptReads(add, cells, reads, baseline, candidate, rules)
	}
	for _, g := range guards {
		add(fmt.Sprintf("every %s run passed", g.Task), g.Correct == g.N, fmt.Sprintf("%d/%d", g.Correct, g.N))
	}
	if len(reads) == 0 && len(guards) == 0 {
		add("tasks measured", false, "the candidate has no measured runs")
	}
	return acc
}

func orAll(xs []string) string {
	if len(xs) == 0 {
		return "all"
	}
	return strings.Join(xs, ", ")
}

// Markdown renders the batch summary.
func Markdown(cells []Cell, acc *Acceptance) string {
	var b strings.Builder
	b.WriteString("## Turn cost\n\n| Arm | Task | n | Median turns | Range | Median cost | Correct | Tool calls per run |\n|---|---|---|---|---|---|---|---|\n")
	for _, c := range cells {
		var mix []string
		for _, cat := range Categories {
			if v := c.CallsPerRun[cat]; v > 0 {
				mix = append(mix, fmt.Sprintf("%s %.1f", cat, v))
			}
		}
		errs := ""
		if c.Errors > 0 {
			errs = fmt.Sprintf(" (%d errored)", c.Errors)
		}
		fmt.Fprintf(&b, "| %s | %s | %d | %.1f | %d–%d | $%.4f | %d/%d%s | %s |\n",
			c.Arm, c.Task, c.N, c.MedianTurns, c.MinTurns, c.MaxTurns, c.MedianCost, c.Correct, c.N, errs, strings.Join(mix, ", "))
	}
	totals := ReadTotals(cells)
	var arms []string
	for a := range totals {
		arms = append(arms, a)
	}
	sort.Slice(arms, func(i, j int) bool {
		return armOrder(arms[i]) < armOrder(arms[j]) || (armOrder(arms[i]) == armOrder(arms[j]) && arms[i] < arms[j])
	})
	if len(arms) > 0 {
		b.WriteString("\n### Read tasks (sum of per-task medians)\n\n| Arm | Turns | Cost | vs control |\n|---|---|---|---|\n")
		ctl, hasCtl := totals[ControlArm]
		for _, a := range arms {
			ratio := "—"
			if hasCtl && ctl.Cost > 0 && ctl.Tasks == totals[a].Tasks {
				ratio = fmt.Sprintf("%.2f×", totals[a].Cost/ctl.Cost)
			}
			fmt.Fprintf(&b, "| %s | %.1f | $%.4f | %s |\n", a, totals[a].Turns, totals[a].Cost, ratio)
		}
	}
	if acc != nil {
		verdict := "PASS"
		if !acc.Pass {
			verdict = "FAIL"
		}
		fmt.Fprintf(&b, "\n### Acceptance: %s against %s — %s\n\n", acc.Candidate, acc.Baseline, verdict)
		for _, c := range acc.Checks {
			mark := "✅"
			if !c.Pass {
				mark = "❌"
			}
			fmt.Fprintf(&b, "- %s %s — %s\n", mark, c.Name, c.Detail)
		}
	}
	return b.String()
}

func acceptReads(add func(string, bool, string), cells, reads []Cell, baseline, candidate string, rules Rules) {
	var wrong, slow []string
	for _, c := range reads {
		if c.Correct < c.N {
			wrong = append(wrong, fmt.Sprintf("%s %d/%d", c.Task, c.Correct, c.N))
		}
		if c.MedianTurns > rules.MaxMedianTurns {
			slow = append(slow, fmt.Sprintf("%s %.1f", c.Task, c.MedianTurns))
		}
	}
	add("every read answer correct", len(wrong) == 0, orAll(wrong))
	add(fmt.Sprintf("median turns per read task <= %.0f", rules.MaxMedianTurns), len(slow) == 0, orAll(slow))
	totals := ReadTotals(cells)
	b, c := totals[baseline], totals[candidate]
	if b.Tasks != c.Tasks || b.Tasks == 0 {
		add("baseline measured on the same read tasks", false, fmt.Sprintf("baseline %d tasks, candidate %d", b.Tasks, c.Tasks))
	} else {
		tr, cr := 1-c.Turns/b.Turns, 1-c.Cost/b.Cost
		add(fmt.Sprintf("read turns at least %.0f%% below baseline", rules.MinTurnReduction*100), tr >= rules.MinTurnReduction,
			fmt.Sprintf("%.1f vs %.1f (%.0f%% fewer)", c.Turns, b.Turns, tr*100))
		add(fmt.Sprintf("read cost at least %.0f%% below baseline", rules.MinCostReduction*100), cr >= rules.MinCostReduction,
			fmt.Sprintf("%.4f vs %.4f (%.0f%% lower)", c.Cost, b.Cost, cr*100))
	}
}
