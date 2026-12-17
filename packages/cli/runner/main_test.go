package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestQuotaAtFivePercentThreshold(t *testing.T) {
	start, end := clampRoundPercent(0.00035), clampRoundPercent(5.0003)
	if start != 0.0003 || clampRoundPercent(end-start) != 5 {
		t.Fatalf("expected a 5%% report from %v to %v", start, end)
	}
}

func TestRetryAfterPartialAcknowledgment(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, "state.json")
	logPath := filepath.Join(dir, "sent-log.jsonl")
	c := Config{MachineID: "a1b2c3d4-e5f6-4789-abcd-ef0123456789"}
	s := State{Version: 1}
	var quotas []Quota
	for i := 0; i < 3; i++ {
		quotas = append(quotas, Quota{Provider: "codex", DetectedPlanTier: "plus_20", WindowType: "7d", ResetsAtIso: "2026-12-19T13:00:00Z", TimestampMs: 1797343200000 + int64(i)*60000, TimestampIso: fmt.Sprintf("2026-12-15T14:0%d:00Z", i), UsedPercent: float64(i * 2)})
	}
	s.settle(c, nil, quotas)
	if len(s.PendingUploads) != 2 {
		t.Fatal("expected two weekly reports")
	}
	if err := s.save(statePath); err != nil {
		t.Fatal(err)
	}
	attempts := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" {
			http.Redirect(w, r, "/ingest", http.StatusMovedPermanently)
			return
		}
		if r.Method != http.MethodPost {
			t.Error("redirect lost POST")
		}
		var body struct{ Bursts []Report }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.Bursts) != 2 {
			t.Error("expected complete retry batch")
		}
		attempts++
		if attempts == 1 {
			fmt.Fprint(w, `{"accepted":1,"excluded":0,"diagnostics":0,"outcomes":[{"index":0,"status":"accepted"}]}`)
			return
		}
		fmt.Fprint(w, `{"accepted":2,"excluded":0,"diagnostics":0,"outcomes":[{"index":0,"status":"accepted"},{"index":1,"status":"accepted"}]}`)
	}))
	defer server.Close()
	if err := s.deliver(server.URL, "302e020100300506032b6570042204200101010101010101010101010101010101010101010101010101010101010101", statePath, logPath); err == nil {
		t.Fatal("incomplete acknowledgment accepted")
	}
	var retry State
	if err := readJSON(statePath, &retry); err != nil || len(retry.PendingUploads) != 2 {
		t.Fatal("reports lost on disk")
	}
	if err := retry.deliver(server.URL, "302e020100300506032b6570042204200101010101010101010101010101010101010101010101010101010101010101", statePath, logPath); err != nil {
		t.Fatal(err)
	}
	if err := readJSON(statePath, &retry); err != nil || len(retry.PendingUploads) != 0 {
		t.Fatal("acknowledged reports still queued")
	}
}

func TestNoCredentialReads(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "auth.json")
	if err := os.WriteFile(target, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if safePath(target) == nil {
		t.Fatal("accepted credential file")
	}
	// OMP keeps OAuth tokens in agent.db (SQLite, with WAL side files).
	for _, name := range []string{"agent.db", "agent.db-wal", "agent.db-shm"} {
		if safePath(filepath.Join(dir, name)) == nil {
			t.Fatalf("accepted OMP credential store %s", name)
		}
	}
	link := filepath.Join(dir, "log.jsonl")
	if err := os.Symlink(target, link); err != nil {
		t.Skip(err)
	}
	if safePath(link) == nil {
		t.Fatal("accepted link to credential file")
	}
}

func TestPlanChangeBetweenScans(t *testing.T) {
	var s State
	c := Config{MachineID: "a1b2c3d4-e5f6-4789-abcd-ef0123456789"}
	for i, plan := range []string{"claude_max_200", "", "claude_pro_20", "claude_max_200", "claude_max_200", ""} {
		if i == 5 {
			c.PlanTiers = map[string]string{"claude": "claude_max_100"}
		}
		s.settle(c, nil, []Quota{{Provider: "claude", DetectedPlanTier: plan, WindowType: "5h", ResetsAtIso: "2026-12-15T19:00:00Z", TimestampMs: 1797343200000 + int64(i)*60000, TimestampIso: fmt.Sprintf("2026-12-15T14:0%d:00Z", i), UsedPercent: float64(i * 6)}})
		if len(s.PendingUploads) != max(0, i-3) {
			t.Fatalf("unexpected report count after reading %d: %d", i, len(s.PendingUploads))
		}
	}
	if s.PendingUploads[0].Payload.PlanTier != "claude_max_200" || s.PendingUploads[1].Payload.PlanTier != "claude_max_100" {
		t.Fatal("wrong plan")
	}
}

func TestClaudeTeamNeedsExplicitTier(t *testing.T) {
	for status, want := range map[claudeStatus]string{
		{Subscription: "team", Plan: "other"}:  "",
		{Subscription: "Team"}:                 "",
		{Subscription: "pro"}:                  "claude_pro_20",
		{Subscription: "ultra"}:                "claude_max_200",
		{Subscription: "max", Plan: "max_5x"}:  "claude_max_100",
		{Subscription: "max", Plan: "max_20x"}: "claude_max_200",
		{Subscription: "max"}:                  "",
	} {
		if got := status.tier(); got != want {
			t.Errorf("%+v.tier() = %q, want %q", status, got, want)
		}
	}
	// A Team account reads quotas with no detected plan. Without an override
	// nothing is reported; with one, reports carry the chosen Team tier.
	for _, override := range []string{"", "claude_team_standard", "claude_team_premium"} {
		var s State
		c := Config{MachineID: "a1b2c3d4-e5f6-4789-abcd-ef0123456789"}
		if override != "" {
			c.PlanTiers = map[string]string{"claude": override}
		}
		for i := range 3 {
			s.settle(c, nil, []Quota{{Provider: "claude", WindowType: "5h", ResetsAtIso: "2026-12-15T19:00:00Z", TimestampMs: 1797343200000 + int64(i)*60000, TimestampIso: fmt.Sprintf("2026-12-15T14:0%d:00Z", i), UsedPercent: float64(i * 6)}})
		}
		if override == "" && len(s.PendingUploads) != 0 {
			t.Fatalf("reported %d Team bursts without an override", len(s.PendingUploads))
		}
		if override != "" && (len(s.PendingUploads) == 0 || s.PendingUploads[0].Payload.PlanTier != override) {
			t.Fatalf("override %s: %+v", override, s.PendingUploads)
		}
	}
}

func TestClaudeProbeOnboardingAndSpinnerStability(t *testing.T) {
	screen := "Welcome to Claude Code v2.1.348\nChoose the text style that looks best with your terminal\n↑/↓ to navigate · enter to continue · ctrl+t to disable highlighting"
	if onboardingKey(screen) != "\r" {
		t.Fatal("expected Enter key for Claude onboarding screen")
	}
	if onboardingKey("Current session\n14% used") != "" {
		t.Fatal("unexpected onboarding key on usage screen")
	}
	a := []Quota{{Provider: "claude", WindowType: "5h", UsedPercent: 14, ResetsAtIso: "2026-12-16T22:00:00Z"}}
	b := []Quota{{Provider: "claude", WindowType: "5h", UsedPercent: 14, ResetsAtIso: "2026-12-16T22:00:00Z"}}
	c := []Quota{{Provider: "claude", WindowType: "5h", UsedPercent: 15, ResetsAtIso: "2026-12-16T22:00:00Z"}}
	if !sameUsageSamples(a, b) {
		t.Fatal("expected identical usage samples to match despite unrelated terminal spinner updates")
	}
	if sameUsageSamples(a, c) || sameUsageSamples(nil, a) {
		t.Fatal("unexpected match for differing or empty samples")
	}
}

func TestDeliverPrunesInvalidQueuedReports(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, "state.json")
	logPath := filepath.Join(dir, "sent-log.jsonl")
	validReport := Report{
		SchemaVersion: 1, Provider: "antigravity", PlanTier: "google_ai_pro_20",
		Model: "gemini-4-neon-medium", ReasoningEffort: "unknown", CliVersion: "1.5.32",
		WindowType: "5h", WindowResetsAtBucket: "2026-12-17T20:00:00Z",
		BucketUtc: "2026-12-17T17:00:00Z", StartTs: "2026-12-17T17:00:00Z",
		EndTs: "2026-12-17T17:15:00Z", MachineID: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
		DeltaPct: 3.5, DeltaInputTokens: 1000, Turns: 2,
	}
	poisonReport := validReport
	poisonReport.Provider = "claude"
	poisonReport.PlanTier = "claude_team" // retired tier

	s := State{
		Version: 1,
		PendingUploads: []Entry{
			{Key: "poison", Payload: poisonReport},
			{Key: "good", Payload: validReport},
		},
	}
	received := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Bursts []Report }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			return
		}
		received = len(body.Bursts)
		fmt.Fprint(w, `{"accepted":1,"excluded":0,"diagnostics":0,"outcomes":[{"index":0,"status":"accepted"}]}`)
	}))
	defer server.Close()
	if err := s.deliver(server.URL, "302e020100300506032b6570042204200101010101010101010101010101010101010101010101010101010101010101", statePath, logPath); err != nil {
		t.Fatalf("deliver failed: %v", err)
	}
	if received != 1 || len(s.PendingUploads) != 0 {
		t.Fatalf("expected 1 valid report delivered and queue empty, got received=%d pending=%d", received, len(s.PendingUploads))
	}
}
