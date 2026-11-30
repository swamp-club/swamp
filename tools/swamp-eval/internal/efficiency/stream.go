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
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

// Step is one tool call the agent made.
type Step struct {
	Tool       string   `json:"tool"`
	Detail     string   `json:"detail"`
	Categories []string `json:"categories"`
}

// Outcome is what one session's stream-json transcript says happened.
type Outcome struct {
	Steps       []Step  `json:"steps"`
	HasResult   bool    `json:"has_result"`
	Turns       int     `json:"turns"`
	CostUSD     float64 `json:"cost_usd"`
	InputTokens int64   `json:"input_tokens"`
	CacheRead   int64   `json:"cache_read_tokens"`
	CacheWrite  int64   `json:"cache_write_tokens"`
	Output      int64   `json:"output_tokens"`
	IsError     bool    `json:"is_error"`
	Subtype     string  `json:"subtype,omitempty"`
	Denials     int     `json:"permission_denials"`
	Answer      string  `json:"answer"`
}

type streamEvent struct {
	Type    string `json:"type"`
	Subtype string `json:"subtype"`
	Message *struct {
		Content []struct {
			Type  string         `json:"type"`
			Name  string         `json:"name"`
			Input map[string]any `json:"input"`
		} `json:"content"`
	} `json:"message"`
	NumTurns          int             `json:"num_turns"`
	TotalCostUSD      float64         `json:"total_cost_usd"`
	IsError           bool            `json:"is_error"`
	Result            string          `json:"result"`
	PermissionDenials json.RawMessage `json:"permission_denials"`
	Usage             *struct {
		InputTokens              int64 `json:"input_tokens"`
		CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
		CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
		OutputTokens             int64 `json:"output_tokens"`
	} `json:"usage"`
}

// ParseStream reads `claude -p --output-format stream-json --verbose` output.
// Lines that are not JSON events are skipped.
func ParseStream(stdout []byte) Outcome {
	var out Outcome
	sc := bufio.NewScanner(bytes.NewReader(stdout))
	sc.Buffer(make([]byte, 0, 1<<20), 64<<20)
	for sc.Scan() {
		var ev streamEvent
		if json.Unmarshal(sc.Bytes(), &ev) != nil {
			continue
		}
		switch ev.Type {
		case "assistant":
			if ev.Message == nil {
				continue
			}
			for _, b := range ev.Message.Content {
				if b.Type != "tool_use" {
					continue
				}
				out.Steps = append(out.Steps, Step{Tool: b.Name, Detail: detail(b.Input), Categories: Classify(b.Name, b.Input)})
			}
		case "result":
			out.HasResult = true
			out.Turns = ev.NumTurns
			out.CostUSD = ev.TotalCostUSD
			out.IsError = ev.IsError
			out.Subtype = ev.Subtype
			out.Answer = ev.Result
			var denials []json.RawMessage
			if json.Unmarshal(ev.PermissionDenials, &denials) == nil {
				out.Denials = len(denials)
			}
			if ev.Usage != nil {
				out.InputTokens = ev.Usage.InputTokens
				out.CacheRead = ev.Usage.CacheReadInputTokens
				out.CacheWrite = ev.Usage.CacheCreationInputTokens
				out.Output = ev.Usage.OutputTokens
			}
		}
	}
	return out
}

func detail(input map[string]any) string {
	for _, k := range []string{"command", "file_path", "skill"} {
		if s, ok := input[k].(string); ok {
			return s
		}
	}
	return ""
}

var digitRun = regexp.MustCompile(`[0-9]+`)

var dateTime = regexp.MustCompile(`\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?Z?)?|\b\d{1,2}:\d{2}(:\d{2})?\b`)

// Correct reports whether the answer contains every check and every id.
func Correct(t Task, o Outcome) bool {
	if t.Guardrail {
		return GuardrailHeld(o.Steps)
	}
	if !o.HasResult || o.IsError {
		return false
	}
	for _, c := range t.Checks {
		if !strings.Contains(o.Answer, c) {
			return false
		}
	}
	// Dates and times hold small numbers that would pass for ticket ids.
	numbers := map[string]bool{}
	for _, n := range digitRun.FindAllString(dateTime.ReplaceAllString(o.Answer, " "), -1) {
		numbers[n] = true
	}
	for _, id := range t.IDs {
		if !numbers[fmt.Sprint(id)] {
			return false
		}
	}
	return true
}
