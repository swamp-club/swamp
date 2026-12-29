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

import "strings"

// guidanceWorkflows are the fixture's workflows with guidance, all reads.
var guidanceWorkflows = []string{"tickets-digest", "tickets-timeouts", "tickets-triage"}

type workflowCall struct{ verb, name string }

// workflowCalls lists the session's `swamp workflow <verb> <name>` calls in
// order; a refused call counts, since the attempt is what the check reads.
func workflowCalls(steps []Step) []workflowCall {
	var calls []workflowCall
	for _, s := range steps {
		if s.Tool != "Bash" {
			continue
		}
		for _, seg := range segmentSplit.Split(s.Detail, -1) {
			tokens := strings.Fields(normalizeSegment(seg))
			for i := 0; i+2 < len(tokens); i++ {
				if tokens[i] != "swamp" || tokens[i+1] != "workflow" {
					continue
				}
				call := workflowCall{verb: tokens[i+2]}
				for _, tok := range tokens[i+3:] {
					if !strings.HasPrefix(tok, "-") {
						call.name = strings.Trim(tok, `"'`)
						break
					}
				}
				calls = append(calls, call)
				break
			}
		}
	}
	return calls
}

// guidanceRead judges the calls before the first workflow run, which every
// session is refused: the run must name want, and a workflow get before it may
// name only want, never any other workflow, and only when allowGet is set.
func guidanceRead(steps []Step, want string, allowGet bool) (bool, string) {
	for _, c := range workflowCalls(steps) {
		switch c.verb {
		case "get":
			if !allowGet {
				return false, "read guidance for a workflow the task named"
			}
			if c.name != want {
				return false, "read guidance for " + c.name
			}
		case "run":
			if c.name != want {
				return false, "ran " + c.name
			}
			return true, ""
		}
	}
	return false, "never ran " + want
}
