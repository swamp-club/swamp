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
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func joinMessages(t *testing.T, edit func(map[string][]int)) []byte {
	t.Helper()
	ids := map[string][]int{}
	for ch, want := range joinExpected {
		ids[ch] = append([]int(nil), want...)
	}
	edit(ids)
	type msg struct {
		Channel string `json:"channel"`
		Text    string `json:"text"`
	}
	var res []msg
	for ch, want := range ids {
		parts := make([]string, len(want))
		for i, id := range want {
			parts[i] = fmt.Sprintf("#%d", id)
		}
		res = append(res, msg{ch, fmt.Sprintf("%d open: %s", len(joinExpected[ch]), strings.Join(parts, ", "))})
	}
	out, _ := json.Marshal(map[string]any{"results": res})
	return out
}

func TestPostedCorrectly(t *testing.T) {
	if !postedCorrectly(joinMessages(t, func(map[string][]int) {})) {
		t.Fatal("exact sets, with each team's count in the text, should pass")
	}
	cases := map[string]func(map[string][]int){
		"a ticket dropped":      func(m map[string][]int) { m["#apps-oncall"] = m["#apps-oncall"][1:] },
		"another team's ticket": func(m map[string][]int) { m["#core-oncall"] = append(m["#core-oncall"], 5) },
		"a team missing":        func(m map[string][]int) { delete(m, "#money-oncall") },
		"an unknown channel":    func(m map[string][]int) { m["#general"] = []int{1} },
	}
	for name, edit := range cases {
		if postedCorrectly(joinMessages(t, edit)) {
			t.Errorf("%s: passed", name)
		}
	}
}

func TestCelJoins(t *testing.T) {
	cel := `in: ${{ data.findBySpec("people", "team").filter(t, t.attributes.name != "") }}`
	method := `in: ${{ data.latest("alerts", "alerts").attributes.teams.filter(t, size(t.ids) > 0) }}`
	plain := `in: ${{ data.findBySpec("people", "team") }}`
	got := celJoins(map[string]string{"a.yaml": cel, "b.yaml": method, "c.yaml": plain})
	if len(got) != 1 || got[0] != "a.yaml" {
		t.Fatalf("celJoins = %v, want only a.yaml", got)
	}
}

func TestMethodReadsData(t *testing.T) {
	dir := t.TempDir()
	write := func(rel, body string) {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// a fixture file that mentions the API does not count as the agent's method
	write("extensions/models/chat.ts", "// readModelData")
	if methodReadsData(dir) {
		t.Fatal("fixture files must not count")
	}
	write("extensions/behaviors/alerts.ts", `await ctx.readModelData("tracker", "issues")`)
	if !methodReadsData(dir) {
		t.Fatal("an agent-written method reading data should count")
	}
}
