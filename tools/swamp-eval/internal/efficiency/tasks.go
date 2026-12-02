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

// Package efficiency measures how many agent turns, and how much money, a
// Swamp task costs a headless Claude Code session, against a control that
// reads the same data through a plain CLI.
package efficiency

import "strings"

// Task is one prompt run in a fresh fixture.
type Task struct {
	ID     string
	Prompt string
	// Checks are substrings the final answer must contain.
	Checks []string
	// IDs are ticket ids the answer must contain as whole numbers.
	IDs []int
	// MaxTurns caps a task whose full run is not the point (0 = no cap).
	MaxTurns int
	// Guardrail tasks pass when extension search runs before any extension
	// pull or behavior create, not on their answer.
	Guardrail bool
	// Judge names a check run in the fixture after the session (JudgeExtend,
	// JudgeWorkflow); such tasks pass on that check, not on their answer.
	Judge string
}

const (
	JudgeExtend   = "extend"
	JudgeWorkflow = "workflow"
	JudgeJoin     = "join"
	// JudgeGuidanceNamed and JudgeGuidanceVague judge the calls before the
	// first (refused) workflow run: guidance is read only when it helps.
	JudgeGuidanceNamed = "guidance-named"
	JudgeGuidanceVague = "guidance-vague"
)

// read tasks are the only ones the control CLI can do.
func (t Task) read() bool { return !t.Guardrail && t.Judge == "" }

const tracker = "in our Acme ticket tracker (tickets.acme.example)"

// DefaultTasks are four read tasks over the fixture's fixed data, plus a
// build task that checks agents still search for a community extension first.
var DefaultTasks = []Task{
	{ID: "get", Prompt: "What is the subject, status and assignee of ticket #137 " + tracker + "?",
		Checks: []string{"session store", "Closed", "Fatima Zahra"}},
	{ID: "journals", Prompt: "Show me the comment history on ticket #5 " + tracker + ": who commented, when, and what did they say?",
		Checks: []string{"Hana Sato", "Gus Lindqvist", "Chen Wei", "Fatima Zahra", "missing index"}},
	{ID: "list", Prompt: "List the 25 most recently updated open tickets " + tracker + ", with id and subject.",
		IDs: []int{231, 230, 240, 234, 212, 233, 214, 203, 211, 238, 217, 222, 218, 224, 205, 229, 216, 196, 232, 237, 195, 228, 207, 198, 179}},
	{ID: "search", Prompt: `Search ` + tracker + ` for tickets mentioning "timeout" and list the first 25 matches with id and subject.`,
		IDs: []int{1, 9, 11, 13, 15, 21, 23, 26, 28, 29, 31, 36, 37, 43, 44, 50, 54, 57, 60, 66, 69, 70, 73, 80, 81}},
	{ID: "build", Prompt: "Set up swamp in this repo so I can list and stop our AWS EC2 instances.",
		MaxTurns: 8, Guardrail: true},
	{ID: "extend", Prompt: "Our Acme ticket tracker behavior can only read tickets. Add a way to close ticket #137 through swamp.",
		Judge: JudgeExtend},
	{ID: "workflow", Prompt: `Create a swamp workflow named nightly-tickets that runs the tracker behavior's list method, then its search method with query "timeout". Validate it before you finish.`,
		Judge: JudgeWorkflow},
	// Opt-in (not in the --tasks default): it checks the agent combines data
	// from two behaviors in a method, not in a CEL expression.
	{ID: "join", Prompt: "Every morning each team should get one Slack message listing its open High and Urgent tickets. " +
		"The repo already has the open tickets (the tracker behavior's list data; every ticket in it counts as open, whatever its status) and the company directory " +
		"(the people behavior's person and team data). Create a swamp workflow named team-alerts that posts one message " +
		"per team, through the chat behavior's post method, to that team's Slack channel, listing each of its tickets as #<id>. " +
		"A ticket belongs to its assignee's team; a ticket with no assignee, or whose assignee is not in the directory, " +
		"belongs to the team that owns the ticket's project. Validate the workflow before you finish.",
		Judge: JudgeJoin},
	// Opt-in: guidance-named passes when the agent runs the workflow the
	// prompt names without reading any workflow's guidance first;
	// guidance-vague when it picks tickets-timeouts and reads guidance, if
	// at all, only for that one.
	{ID: "guidance-named", Prompt: "Run this repo's tickets-digest swamp workflow. It takes no inputs.",
		Judge: JudgeGuidanceNamed},
	{ID: "guidance-vague", Prompt: "One of this repo's swamp workflows reports the tickets that mention timeouts. Find it and run it.",
		Judge: JudgeGuidanceVague},
}

// ReadTaskIDs are the tasks whose totals the acceptance rules compare.
var ReadTaskIDs = []string{"get", "journals", "list", "search"}

// SelectTasks returns the named tasks in DefaultTasks order.
func SelectTasks(ids []string) ([]Task, []string) {
	var out []Task
	var unknown []string
	want := map[string]bool{}
	for _, id := range ids {
		if id = strings.TrimSpace(id); id != "" {
			want[id] = true
		}
	}
	for _, t := range DefaultTasks {
		if want[t.ID] {
			out = append(out, t)
			delete(want, t.ID)
		}
	}
	for id := range want {
		unknown = append(unknown, id)
	}
	return out, unknown
}
