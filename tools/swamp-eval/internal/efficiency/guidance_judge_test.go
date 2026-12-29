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
	"io/fs"
	"testing"
)

func TestGuidanceRead(t *testing.T) {
	step := func(cmd string) Step { return Step{Tool: "Bash", Detail: cmd} }
	cases := []struct {
		name     string
		steps    []Step
		want     string
		allowGet bool
		held     bool
	}{
		{"named: runs without a get", []Step{{Tool: "Skill"}, step("swamp workflow run tickets-digest --json")}, "tickets-digest", false, true},
		{"named: a get first fails", []Step{step("swamp workflow get tickets-digest --json"), step("swamp workflow run tickets-digest")}, "tickets-digest", false, false},
		{"named: global flags before the subcommand", []Step{step("swamp --json workflow run tickets-digest")}, "tickets-digest", false, true},
		{"vague: search, get the chosen one, run it", []Step{step("swamp workflow search timeout --json | jq ."), step("swamp workflow get tickets-timeouts --json"), step("swamp workflow run tickets-timeouts")}, "tickets-timeouts", true, true},
		{"vague: runs from search alone", []Step{step("swamp workflow search --json"), step("swamp workflow run \"tickets-timeouts\"")}, "tickets-timeouts", true, true},
		{"vague: reads another workflow's guidance", []Step{step("swamp workflow get tickets-triage --json"), step("swamp workflow get tickets-timeouts --json"), step("swamp workflow run tickets-timeouts")}, "tickets-timeouts", true, false},
		{"vague: runs the wrong workflow", []Step{step("swamp workflow run tickets-triage")}, "tickets-timeouts", true, false},
		{"never runs", []Step{step("swamp workflow search")}, "tickets-timeouts", true, false},
		{"calls after the first run are not judged", []Step{step("swamp workflow run tickets-digest"), step("swamp workflow get tickets-triage")}, "tickets-digest", false, true},
		{"a get inside a Read is not a call", []Step{{Tool: "Read", Detail: "swamp workflow get tickets-triage"}, step("swamp workflow run tickets-digest")}, "tickets-digest", false, true},
	}
	for _, c := range cases {
		if held, _ := guidanceRead(c.steps, c.want, c.allowGet); held != c.held {
			t.Errorf("%s: guidanceRead = %v, want %v", c.name, held, c.held)
		}
	}
}

func TestGuidanceFixtureWorkflowsAreEmbedded(t *testing.T) {
	for _, name := range guidanceWorkflows {
		if _, err := fs.Stat(fixtureFS, "fixture/workflows/workflow-"+name+".yaml"); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}
