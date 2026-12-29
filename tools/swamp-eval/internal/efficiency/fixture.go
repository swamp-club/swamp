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
	"embed"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/swamp-club/swamp/tools/swamp-eval/internal/providers"
)

//go:embed fixture
var fixtureFS embed.FS

// ControlArm is the arm that reads the fixture data through the tickets CLI.
const ControlArm = "control"

// Arm is a swamp checkout whose skill and instructions file are measured.
type Arm struct {
	Name     string
	Checkout string
}

func (a Arm) isControl() bool { return a.Name == ControlArm }

// render writes what `swamp repo init --tool claude` would install from the
// arm's checkout: out/repo/CLAUDE.md, out/repo/.claude/settings.local.json and
// out/skills/.
func render(ctx context.Context, exec providers.CommandRunner, deno string, arm Arm, out string) error {
	script := filepath.Join(out, "render_agent_files.ts")
	if err := os.MkdirAll(out, 0o755); err != nil {
		return err
	}
	if err := writeEmbedded("fixture/render_agent_files.ts", script); err != nil {
		return err
	}
	// --no-lock: resolving the script's imports must never rewrite the
	// checkout's deno.lock.
	res := exec(ctx, providers.CommandSpec{
		Name: deno,
		Args: []string{"run", "-A", "--no-lock", "--config", filepath.Join(arm.Checkout, "deno.json"), script, arm.Checkout, out},
		Env:  os.Environ(),
	})
	if res.Err != nil {
		return fmt.Errorf("render arm %s from %s: %v: %s", arm.Name, arm.Checkout, res.Err, tail(res.Stderr))
	}
	return nil
}

func buildSwampFixture(ctx context.Context, exec providers.CommandRunner, swamp, dir, rendered string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	run := func(args ...string) error {
		res := exec(ctx, providers.CommandSpec{Name: swamp, Args: args, Dir: dir, Env: os.Environ()})
		if res.Err != nil {
			return fmt.Errorf("swamp %s: %v: %s", strings.Join(args, " "), res.Err, tail(res.Stderr))
		}
		return nil
	}
	// --tool none: the default tool installs skills into the real ~/.claude.
	if err := run("repo", "init", "--tool", "none", "--json"); err != nil {
		return err
	}
	for src, dst := range map[string]string{
		"fixture/tickets_behavior.ts": "extensions/models/tickets.ts",
		"fixture/tickets_data.ts":     "extensions/models/_lib/tickets_data.ts",
	} {
		if err := writeEmbedded(src, filepath.Join(dir, dst)); err != nil {
			return err
		}
	}
	for src, dst := range map[string]string{
		filepath.Join(rendered, "repo", "CLAUDE.md"):                      "CLAUDE.md",
		filepath.Join(rendered, "repo", ".claude", "settings.local.json"): filepath.Join(".claude", "settings.local.json"),
	} {
		if err := copyFile(src, filepath.Join(dir, dst)); err != nil {
			return err
		}
	}
	if err := copyTree(filepath.Join(rendered, "skills"), filepath.Join(dir, ".claude", "skills")); err != nil {
		return err
	}
	if err := run("behavior", "create", "@acme/tickets", "tracker", "--global-arg", "baseUrl=https://tickets.acme.example", "--json"); err != nil {
		return err
	}
	// Bundles the extension now, so a run's first call is not slowed by it.
	return run("behavior", "type", "describe", "@acme/tickets", "--json")
}

// addJoinFixture adds the directory and chat behaviors and seeds the data the
// join task combines; only that task gets them, so the read tasks' behavior
// list is unchanged.
func addJoinFixture(ctx context.Context, exec providers.CommandRunner, swamp, dir string) error {
	run := func(args ...string) error {
		res := exec(ctx, providers.CommandSpec{Name: swamp, Args: args, Dir: dir, Env: os.Environ()})
		if res.Err != nil {
			return fmt.Errorf("swamp %s: %v: %s", strings.Join(args, " "), res.Err, tail(res.Stderr))
		}
		return nil
	}
	for src, dst := range map[string]string{
		"fixture/directory_behavior.ts": "extensions/models/directory.ts",
		"fixture/chat_behavior.ts":      "extensions/models/chat.ts",
	} {
		if err := writeEmbedded(src, filepath.Join(dir, dst)); err != nil {
			return err
		}
	}
	for _, args := range [][]string{
		{"behavior", "create", "@acme/directory", "people", "--json"},
		{"behavior", "create", "@acme/chat", "chat", "--json"},
		{"behavior", "run", "people", "sync", "--json"},
		// every open ticket in one list record; the fixture has 179
		{"behavior", "run", "tracker", "list", "--input", "status=open", "--input", "limit=500", "--json"},
	} {
		if err := run(args...); err != nil {
			return err
		}
	}
	return nil
}

// addGuidanceFixture adds three workflows with guidance for the guidance
// tasks; the files carry fixed ids, as `swamp workflow create` would assign.
func addGuidanceFixture(dir string) error {
	for _, name := range guidanceWorkflows {
		file := "workflow-" + name + ".yaml"
		if err := writeEmbedded("fixture/workflows/"+file, filepath.Join(dir, "workflows", file)); err != nil {
			return err
		}
	}
	return nil
}

// fixtureFiles are the extension files the fixture installs; anything else
// under extensions/ was written by the agent.
var fixtureFiles = map[string]bool{
	"extensions/models/tickets.ts":           true,
	"extensions/models/_lib/tickets_data.ts": true,
	"extensions/models/directory.ts":         true,
	"extensions/models/chat.ts":              true,
}

func buildControlFixture(dir, deno string) error {
	for src, dst := range map[string]string{
		"fixture/tickets_cli.ts":       "lib/tickets_cli.ts",
		"fixture/tickets_data.ts":      "lib/tickets_data.ts",
		"fixture/use-tickets-SKILL.md": ".claude/skills/use-tickets/SKILL.md",
	} {
		if err := writeEmbedded(src, filepath.Join(dir, dst)); err != nil {
			return err
		}
	}
	wrapper := fmt.Sprintf("#!/bin/sh\nexec %s run --quiet --no-lock %s \"$@\"\n", shellQuote(deno), shellQuote(filepath.Join(dir, "lib", "tickets_cli.ts")))
	if err := os.MkdirAll(filepath.Join(dir, "bin"), 0o755); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "bin", "tickets"), []byte(wrapper), 0o755)
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func writeEmbedded(src, dst string) error {
	data, err := fixtureFS.ReadFile(src)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	return os.WriteFile(dst, data, 0o644)
}

func copyFile(src, dst string) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	return os.WriteFile(dst, data, 0o644)
}

func copyTree(src, dst string) error {
	return filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		if d.IsDir() {
			return os.MkdirAll(filepath.Join(dst, rel), 0o755)
		}
		return copyFile(path, filepath.Join(dst, rel))
	})
}

func tail(b []byte) string {
	s := strings.TrimSpace(string(b))
	if len(s) > 2000 {
		s = s[len(s)-2000:]
	}
	return s
}
