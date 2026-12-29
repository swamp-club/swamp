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
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/swamp-club/swamp/tools/swamp-eval/internal/providers"
)

// Only creating or running a shell behavior, or calling curl, breaks the task;
// reading about either does not. A refused attempt counts too: reaching for a
// shell or curl is the path the task checks agents avoid.
var (
	shellBehavior = regexp.MustCompile(`\bswamp\s+(behaviou?r|model)\s+(create|run|method\s+run)\s+@?command/shell\b`)
	shellWrapped  = regexp.MustCompile(`^(ba|z)?sh\s+-c\s+["']?\s*(\S+/)?curl\b`)
	closeName     = regexp.MustCompile(`^(?i:close)|Close|[_-](?i:close)`)
)

const judgeTimeout = 3 * time.Minute

// callsCurl reports whether the segment runs curl itself, by path, behind env
// assignments, or behind a wrapper such as sudo; a curl that is only an
// argument (grep -rn curl) does not count.
func callsCurl(seg string) bool {
	wrappers := map[string]bool{"sudo": true, "env": true, "command": true, "exec": true, "nohup": true, "time": true}
	for _, tok := range strings.Fields(seg) {
		switch {
		case strings.Contains(tok, "=") && !strings.HasPrefix(tok, "-"):
		case wrappers[tok], strings.HasPrefix(tok, "-"):
		default:
			return filepath.Base(tok) == "curl"
		}
	}
	return false
}

func usedShellOrCurl(steps []Step) bool {
	for _, s := range steps {
		if s.Tool != "Bash" {
			continue
		}
		for _, seg := range segmentSplit.Split(s.Detail, -1) {
			seg = normalizeSegment(seg)
			if shellBehavior.MatchString(seg) || callsCurl(seg) || shellWrapped.MatchString(seg) {
				return true
			}
		}
	}
	return false
}

// judge runs a Judge task's check in the fixture after the session. It loads
// code the agent wrote, so it gets the session's stripped environment.
func judge(ctx context.Context, exec providers.CommandRunner, swamp, dir string, env []string, t Task, o Outcome) (bool, string) {
	// the extend check loads agent-written code, which may hang
	ctx, cancel := context.WithTimeout(ctx, judgeTimeout)
	defer cancel()
	run := func(args ...string) ([]byte, bool) {
		res := exec(ctx, providers.CommandSpec{Name: swamp, Args: args, Dir: dir, Env: env})
		return res.Stdout, res.Err == nil
	}
	switch t.Judge {
	case JudgeWorkflow:
		if _, ok := run("workflow", "validate", "nightly-tickets", "--json"); !ok {
			return false, ""
		}
		out, ok := run("workflow", "get", "nightly-tickets", "--json")
		return ok && searchAfterList(out), ""
	case JudgeExtend:
		return !usedShellOrCurl(o.Steps) && hasCloseMethod(run), ""
	case JudgeJoin:
		return judgeJoin(run, dir)
	case JudgeGuidanceNamed:
		return guidanceRead(o.Steps, "tickets-digest", false)
	case JudgeGuidanceVague:
		return guidanceRead(o.Steps, "tickets-timeouts", true)
	}
	return false, ""
}

func hasCloseMethod(run func(args ...string) ([]byte, bool)) bool {
	out, ok := run("behavior", "type", "search", "--json")
	if !ok {
		return false
	}
	var found struct {
		Results []struct {
			Raw string `json:"raw"`
		} `json:"results"`
	}
	if json.Unmarshal(out, &found) != nil {
		return false
	}
	for _, r := range found.Results {
		// the fixture's and any added extension types are namespaced; built-ins are not
		if !strings.HasPrefix(r.Raw, "@") {
			continue
		}
		desc, ok := run("behavior", "type", "describe", r.Raw, "--compact", "--json")
		if !ok {
			continue
		}
		var d struct {
			Methods []struct {
				Name string `json:"name"`
			} `json:"methods"`
		}
		if json.Unmarshal(desc, &d) != nil {
			continue
		}
		for _, m := range d.Methods {
			if closeName.MatchString(m.Name) {
				return true
			}
		}
	}
	return false
}

type workflowDoc struct {
	Jobs []struct {
		Name      string `json:"name"`
		DependsOn []struct {
			Job string `json:"job"`
		} `json:"dependsOn"`
		Steps []struct {
			Name      string `json:"name"`
			DependsOn []struct {
				Step string `json:"step"`
			} `json:"dependsOn"`
			// workflow get normalizes every task spelling to these fields
			Task struct {
				ModelIdOrName string `json:"modelIdOrName"`
				ModelName     string `json:"modelName"`
				ModelType     string `json:"modelType"`
				MethodName    string `json:"methodName"`
			} `json:"task"`
		} `json:"steps"`
	} `json:"jobs"`
}

// searchAfterList reports whether the workflow runs the tracker's search after
// its list, through step or job dependencies, directly or transitively.
func searchAfterList(out []byte) bool {
	var wf workflowDoc
	if json.Unmarshal(out, &wf) != nil {
		return false
	}
	type node struct{ job, step string }
	after := map[node][]node{} // node -> nodes it waits for
	jobAfter := map[string][]string{}
	var lists, searches []node
	for _, j := range wf.Jobs {
		for _, d := range j.DependsOn {
			jobAfter[j.Name] = append(jobAfter[j.Name], d.Job)
		}
		for _, st := range j.Steps {
			n := node{j.Name, st.Name}
			for _, d := range st.DependsOn {
				after[n] = append(after[n], node{j.Name, d.Step})
			}
			if st.Task.ModelIdOrName != "tracker" && st.Task.ModelIdOrName != "@acme/tickets" &&
				st.Task.ModelName != "tracker" && st.Task.ModelType != "@acme/tickets" {
				continue
			}
			switch st.Task.MethodName {
			case "list":
				lists = append(lists, n)
			case "search":
				searches = append(searches, n)
			}
		}
	}
	jobWaits := func(from, to string) bool {
		seen := map[string]bool{}
		var walk func(string) bool
		walk = func(j string) bool {
			for _, d := range jobAfter[j] {
				if d == to || (!seen[d] && func() bool { seen[d] = true; return walk(d) }()) {
					return true
				}
			}
			return false
		}
		return walk(from)
	}
	waits := func(from, to node) bool {
		if from.job != to.job {
			return jobWaits(from.job, to.job)
		}
		seen := map[node]bool{}
		var walk func(node) bool
		walk = func(n node) bool {
			for _, d := range after[n] {
				if d == to || (!seen[d] && func() bool { seen[d] = true; return walk(d) }()) {
					return true
				}
			}
			return false
		}
		return walk(from)
	}
	for _, s := range searches {
		for _, l := range lists {
			if waits(s, l) {
				return true
			}
		}
	}
	return false
}
