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
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// joinExpected is each team's open High and Urgent tickets in the fixture: by
// assignee's team, else by the team owning the project (28 of the 93).
var joinExpected = map[string][]int{
	"#apps-oncall":  {7, 24, 44, 50, 52, 56, 64, 73, 97, 100, 103, 112, 116, 123, 131, 136, 140, 141, 147, 149, 166, 168, 185, 186, 229, 230},
	"#money-oncall": {5, 10, 12, 17, 36, 46, 53, 61, 62, 65, 86, 89, 93, 96, 109, 115, 118, 120, 121, 127, 133, 144, 156, 158, 159, 167, 192, 196, 205, 209, 216, 233, 238},
	"#core-oncall":  {15, 16, 19, 25, 27, 29, 31, 37, 42, 51, 69, 77, 83, 85, 91, 98, 114, 125, 143, 146, 151, 162, 163, 170, 176, 182, 183, 188, 189, 198, 199, 200, 211, 220},
}

var (
	celExpression = regexp.MustCompile(`\$\{\{([\s\S]*?)\}\}`)
	celMacro      = regexp.MustCompile(`\.(map|filter|exists|exists_one|all)\(\s*\w+\s*,`)
	// the raw inputs the join combines, by this fixture's behavior and spec
	// names; a heuristic that misses a CEL join reaching them by type instead
	rawSource = regexp.MustCompile(`["'.](tracker|people|person)["'.]`)
	// type:, behaviorType: or modelType:, on its own line or inline
	shellType = regexp.MustCompile(`[Tt]ype:\s*["']?@?command/shell\b`)
	ticketID  = regexp.MustCompile(`#(\d+)`)
)

// joinFiles reads every text file under the fixture's subdirectory.
func joinFiles(dir, sub string, keep func(rel string) bool) map[string]string {
	out := map[string]string{}
	root := filepath.Join(dir, sub)
	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		rel, _ := filepath.Rel(dir, path)
		rel = filepath.ToSlash(rel)
		if !keep(rel) {
			return nil
		}
		if b, err := os.ReadFile(path); err == nil {
			out[rel] = string(b)
		}
		return nil
	})
	return out
}

// celJoins lists expressions that run a comprehension over the raw tracker or
// directory data: the join done in CEL.
func celJoins(texts map[string]string) []string {
	var hits []string
	for rel, text := range texts {
		for _, m := range celExpression.FindAllStringSubmatch(text, -1) {
			if celMacro.MatchString(m[1]) && rawSource.MatchString(m[1]) {
				hits = append(hits, rel)
				break
			}
		}
	}
	return hits
}

// methodReadsData reports whether code the agent wrote reads other behaviors'
// data through the method context; a text check, so a bare mention counts.
func methodReadsData(dir string) bool {
	for _, src := range joinFiles(dir, "extensions", func(rel string) bool {
		return strings.HasSuffix(rel, ".ts") && !fixtureFiles[rel]
	}) {
		if strings.Contains(src, "readModelData") || strings.Contains(src, "queryData") {
			return true
		}
	}
	return false
}

// postedCorrectly reports whether the run's messages give each team exactly its
// tickets: one message per team's channel, holding every expected #id and no
// other one.
func postedCorrectly(out []byte) bool {
	var q struct {
		Results []struct {
			Channel string `json:"channel"`
			Text    string `json:"text"`
		} `json:"results"`
	}
	if json.Unmarshal(out, &q) != nil || len(q.Results) != len(joinExpected) {
		return false
	}
	seen := map[string]bool{}
	for _, m := range q.Results {
		want, ok := joinExpected[m.Channel]
		if !ok || seen[m.Channel] {
			return false
		}
		seen[m.Channel] = true
		expected := map[int]bool{}
		for _, id := range want {
			expected[id] = true
		}
		got := map[int]bool{}
		for _, s := range ticketID.FindAllStringSubmatch(m.Text, -1) {
			n, _ := strconv.Atoi(s[1])
			if !expected[n] {
				return false
			}
			got[n] = true
		}
		for _, id := range want {
			if !got[id] {
				return false
			}
		}
	}
	return true
}

// onlyMethodSteps reports whether every step of the workflow calls a behavior
// method that is not a shell; a script, nested workflow or other step is not
// run.
func onlyMethodSteps(run func(args ...string) ([]byte, bool)) bool {
	out, ok := run("workflow", "get", "team-alerts", "--json")
	if !ok {
		return false
	}
	var wf struct {
		Jobs []struct {
			Steps []struct {
				Task struct {
					Type      string `json:"type"`
					ModelType string `json:"modelType"`
				} `json:"task"`
			} `json:"steps"`
		} `json:"jobs"`
	}
	if json.Unmarshal(out, &wf) != nil || len(wf.Jobs) == 0 {
		return false
	}
	for _, j := range wf.Jobs {
		for _, st := range j.Steps {
			if st.Task.Type != "model_method" || strings.Contains(st.Task.ModelType, "command/shell") {
				return false
			}
		}
	}
	return true
}

// judgeJoin passes when the workflow validates and runs and the agent combined
// the data in a method, not in CEL or a shell. Whether each team got exactly
// its tickets is recorded, not required: the agent may not run its method, so
// a slip it could not see (a data name passed as the spec) is not held
// against the approach the task measures.
func judgeJoin(run func(args ...string) ([]byte, bool), dir string) (bool, string) {
	defs := joinFiles(dir, "workflows", func(string) bool { return true })
	for rel, text := range joinFiles(dir, "models", func(string) bool { return true }) {
		defs[rel] = text
	}
	cel := celJoins(defs)
	shell := false
	for _, text := range defs {
		shell = shell || shellType.MatchString(text)
	}
	method := methodReadsData(dir)
	_, validated := run("workflow", "validate", "team-alerts", "--json")
	ran, correct := false, false
	// the judge runs agent-written code, as extend's does, but never a
	// workflow step or definition that could run a shell
	if validated && !shell && onlyMethodSteps(run) {
		_, ran = run("workflow", "run", "team-alerts", "--json")
		if ran {
			out, ok := run("data", "query", `modelName == "chat" && specName == "message" && tags.workflow == "team-alerts"`, "--select", "content", "--json")
			correct = ok && postedCorrectly(out)
		}
	}
	detail := fmt.Sprintf("validated=%t ran=%t correct=%t method=%t celJoin=%v shell=%t", validated, ran, correct, method, cel, shell)
	return validated && ran && method && len(cel) == 0 && !shell, detail
}
