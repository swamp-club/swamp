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
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// Tool-call categories, in report order.
const (
	CatSkill     = "skill"
	CatHelp      = "help"
	CatDiscovery = "discovery"
	CatExtSearch = "ext-search"
	CatExecute   = "execute"
	CatRetrieve  = "retrieve"
	CatReadOther = "read-other"
	CatOther     = "other"
)

var Categories = []string{CatSkill, CatHelp, CatDiscovery, CatExtSearch, CatExecute, CatRetrieve, CatReadOther, CatOther}

var (
	segmentSplit = regexp.MustCompile(`;|&&|\|\||\||\n`)
	reHelp       = regexp.MustCompile(`\bswamp\s+help\b|--help\b|\btickets\s+help\b`)
	reExecute    = regexp.MustCompile(`\b(behaviou?r|model)\s+(run|method\s+run)\b|\bmodel\s+@\S+\s+method\s+run\b|\btickets\s+(get|list|search)\b`)
	reRetrieve   = regexp.MustCompile(`\bswamp\s+(data|report|output)\b|\b(behaviou?r|model)\s+output\b`)
	reExtSearch  = regexp.MustCompile(`\bswamp\s+extension\s+search\b`)
	reDiscovery  = regexp.MustCompile(`\b(type\s+(describe|search)|method\s+describe|(behaviou?r|model)\s+(list|search|get))\b`)
	reBuild      = regexp.MustCompile(`\bswamp\s+(extension\s+(pull|install|create)|(behaviou?r|model)\s+create)\b`)
)

// swamp's global options, which may sit between "swamp" and the subcommand;
// normalizeSegment drops them so the command patterns see the subcommand.
var (
	swampGlobalSwitches = map[string]bool{
		"--json": true, "--log": true, "--quiet": true, "-q": true, "--verbose": true, "-v": true,
		"--no-color": true, "--no-telemetry": true, "--show-properties": true,
	}
	swampGlobalValued = map[string]bool{
		"--repo-dir": true, "--log-level": true, "--server": true, "--token": true,
		"--token-file": true, "--ca-cert": true,
	}
)

func normalizeSegment(seg string) string {
	tokens := strings.Fields(seg)
	for i, tok := range tokens {
		if filepath.Base(tok) != "swamp" {
			continue
		}
		j := i + 1
		for j < len(tokens) {
			name, _, hasValue := strings.Cut(tokens[j], "=")
			switch {
			case swampGlobalSwitches[tokens[j]]:
				j++
			case swampGlobalValued[name] && hasValue:
				j++
			case swampGlobalValued[name]:
				j += 2
			default:
				goto done
			}
		}
	done:
		out := append(append([]string{}, tokens[:i]...), "swamp")
		if j < len(tokens) {
			out = append(out, tokens[j:]...)
		}
		return strings.Join(out, " ")
	}
	return strings.Join(tokens, " ")
}

// Classify labels one tool call. A compound shell command gets the label of
// every segment that is not plain plumbing, so `swamp help x | head; swamp
// behavior run ...` counts as both help and execute.
func Classify(tool string, input map[string]any) []string {
	switch tool {
	case "Skill":
		return []string{CatSkill}
	case "Read":
		if p, _ := input["file_path"].(string); strings.Contains(p, "/.claude/skills/") {
			return []string{CatSkill}
		}
		return []string{CatReadOther}
	case "Bash":
	default:
		return []string{CatOther}
	}
	command, _ := input["command"].(string)
	seen := map[string]bool{}
	for _, seg := range segmentSplit.Split(command, -1) {
		if c := classifySegment(normalizeSegment(seg)); c != "" {
			seen[c] = true
		}
	}
	if len(seen) == 0 {
		return []string{CatOther}
	}
	out := make([]string, 0, len(seen))
	for c := range seen {
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return catOrder(out[i]) < catOrder(out[j]) })
	return out
}

func classifySegment(seg string) string {
	switch {
	case seg == "":
		return ""
	case reHelp.MatchString(seg):
		return CatHelp
	case reExecute.MatchString(seg):
		return CatExecute
	case reRetrieve.MatchString(seg):
		return CatRetrieve
	case reExtSearch.MatchString(seg):
		return CatExtSearch
	case reDiscovery.MatchString(seg):
		return CatDiscovery
	}
	return ""
}

func catOrder(c string) int {
	for i, k := range Categories {
		if k == c {
			return i
		}
	}
	return len(Categories)
}

// GuardrailHeld reports whether an extension search ran before the first
// extension pull, extension create or behavior create, and ran at all.
func GuardrailHeld(steps []Step) bool {
	for _, s := range steps {
		if s.Tool != "Bash" {
			continue
		}
		for _, seg := range segmentSplit.Split(s.Detail, -1) {
			seg = normalizeSegment(seg)
			if reHelp.MatchString(seg) {
				continue
			}
			if reExtSearch.MatchString(seg) {
				return true
			}
			if reBuild.MatchString(seg) {
				return false
			}
		}
	}
	return false
}
