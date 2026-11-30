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

package app

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fakeCheckout(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	p := filepath.Join(dir, "src", "domain", "repo", "repo_service.ts")
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestArmFlagsSet(t *testing.T) {
	checkout := fakeCheckout(t)
	var arms armFlags
	if err := arms.Set("baseline=" + checkout); err != nil {
		t.Fatal(err)
	}
	if len(arms) != 1 || arms[0].Name != "baseline" || arms[0].Checkout != checkout {
		t.Fatalf("arms = %+v", arms)
	}
	for _, bad := range []string{
		"baseline=" + checkout,
		"control=" + checkout,
		"nameonly",
		"=" + checkout,
		"x=" + t.TempDir(),
		"../../x=" + checkout,
		"a/b=" + checkout,
		"a b=" + checkout,
	} {
		if err := arms.Set(bad); err == nil {
			t.Errorf("Set(%q) accepted", bad)
		}
	}
}

func TestEfficiencyUsageErrors(t *testing.T) {
	checkout := fakeCheckout(t)
	cases := []struct {
		args []string
		want string
	}{
		{nil, "at least one --arm"},
		{[]string{"--arm", "a=" + checkout, "--reps", "1"}, "--reps must be at least 2"},
		{[]string{"--arm", "a=" + checkout, "--tasks", "get,nope"}, "unknown tasks: nope"},
		{[]string{"--arm", "a=" + checkout, "--candidate", "b"}, `no --arm named "b"`},
		{[]string{"--arm", "a=" + checkout, "--arm", "b=" + checkout, "--baseline", "a", "--candidate", "a"}, "both"},
		{[]string{"--arm", "a=" + checkout, "extra"}, "no positional arguments"},
	}
	for _, c := range cases {
		h := newHarness(t, oracle(), nil)
		if code := Main(context.Background(), append([]string{"efficiency"}, c.args...), h.env); code != ExitUsage {
			t.Errorf("%v: exit %d, want %d", c.args, code, ExitUsage)
		}
		if !strings.Contains(h.stderr.String(), c.want) {
			t.Errorf("%v: stderr %q, want %q", c.args, h.stderr.String(), c.want)
		}
	}
}
