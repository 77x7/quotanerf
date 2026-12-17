package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type proxyFixture struct {
	Before, After []proxyAccount
	Rows          []json.RawMessage
	Cases         []struct {
		Name                                            string
		Bursts, Snapshots, Trailing, Dropped, PlusInput int
		Enabled                                         int64 `json:"enabled_at"`
		Rows, Files, Prior                              []json.RawMessage
		Models                                          json.RawMessage
	}
}

func loadProxyFixture(t *testing.T) (Config, proxyFixture) {
	t.Helper()
	var f proxyFixture
	if err := readJSON("../test/proxy.json", &f); err != nil {
		t.Fatal(err)
	}
	c := Config{MachineID: "0123456789abcdef", Proxy: &proxyConfig{Retention: 900}, PlanTiers: map[string]string{"claude": "claude_max_100", "codex": "pro_500"}}
	return c, f
}

func TestProxyIntervals(t *testing.T) {
	c, f := loadProxyFixture(t)
	start := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	first := settleProxy(c, nil, f.Before, nil, start)
	end := start + 900000
	next := settleProxy(c, first, f.After, f.Rows, end)
	early := settleProxy(c, nil, f.Before, f.Rows, end)
	settled := settleProxy(c, early, f.After, nil, end+1000)
	if len(early.Preview) != 0 || len(settled.Preview) != 3 || len(settleProxy(c, settled, f.After, nil, end+2000).Preview) != 0 {
		t.Fatal("lost or repeated a request popped after the quota observation")
	}
	if len(next.Preview) != 3 {
		t.Fatalf("unexpected reports: %+v", next.Preview)
	}
	a, b, d := next.Preview[0].Payload, next.Preview[1].Payload, next.Preview[2].Payload
	if a.MachineID != c.MachineID || a.PlanTier != "pro_200" || a.WindowType != "7d" || a.DeltaPct != 4 || a.Turns != 2 || a.Model != "demo-one" || a.ReasoningEffort != "high" || a.DeltaInputTokens != 90 || a.DeltaCachedTokens != 30 || a.DeltaOutputTokens != 34 || a.DeltaReasoningTokens != 10 {
		t.Fatalf("codex: %+v", a)
	}
	if b.PlanTier != "claude_max_100" || b.WindowType != "5h" || b.DeltaPct != 3 || b.DeltaInputTokens != 50 || b.DeltaCachedTokens != 9 || b.DeltaCacheWriteTokens != 7 {
		t.Fatalf("claude: %+v", b)
	}
	if d.PlanTier != "plus_20" || d.WindowType != "7d" || d.DeltaPct != 6 || d.DeltaInputTokens != 63 {
		t.Fatalf("second codex: %+v", d)
	}
	if len(settleProxy(c, first, f.After, nil, end).Preview) != 0 || len(settleProxy(c, first, f.After, f.Rows, end+1).Preview) != 0 {
		t.Fatal("reported across a drained or expired queue")
	}
	c.PlanTiers = nil
	f.After[0].Disabled = true
	f.After[2].Disabled = true
	if len(settleProxy(c, first, f.After, f.Rows, end).Preview) != 0 {
		t.Fatal("reported a disabled account or unknown plan")
	}
}

func TestProxySync(t *testing.T) {
	c, f := loadProxyFixture(t)
	dir := t.TempDir()
	const key = "synthetic-management-example"
	c.Proxy.KeyFile = filepath.Join(dir, "management")
	if err := os.WriteFile(c.Proxy.KeyFile, []byte(key), 0600); err != nil {
		t.Fatal(err)
	}
	pops := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+key {
			w.WriteHeader(401)
			return
		}
		switch r.URL.RequestURI() {
		case "/auth-files":
			files := f.Before
			if pops > 0 {
				files = f.After
			}
			json.NewEncoder(w).Encode(map[string][]proxyAccount{"files": files})
		case "/usage-queue?count=10000":
			pops++
			if pops == 1 {
				w.Write([]byte("[]"))
				return
			}
			json.NewEncoder(w).Encode(f.Rows)
		default:
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	c.Proxy.URL = server.URL
	s := State{LastQuotaMs: map[string]int64{}}
	for i := 0; i < 2; i++ {
		if err := s.collectProxy(c, filepath.Join(dir, "state.json")); err != nil {
			t.Fatal(err)
		}
	}
	data, err := json.Marshal(s)
	if err != nil || bytes.Contains(data, []byte(key)) || bytes.Contains(data, []byte("sample-")) || len(s.PendingUploads) != 3 {
		t.Fatal("invalid proxy sync or private data in state")
	}
}

func TestProxyCases(t *testing.T) {
	c, f := loadProxyFixture(t)
	for _, tc := range f.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			dir := t.TempDir()
			p := proxyConfig{Retention: 900, KeyFile: filepath.Join(dir, "management")}
			p.EnabledAt = tc.Enabled
			c.Proxy = &p
			if err := os.WriteFile(p.KeyFile, []byte("synthetic-management-example"), 0600); err != nil {
				t.Fatal(err)
			}
			var raw struct{ After, Rows []json.RawMessage }
			if err := readJSON("../test/proxy.json", &raw); err != nil {
				t.Fatal(err)
			}
			if tc.Models != nil {
				raw.After[1] = json.RawMessage(fmt.Sprintf(`{"auth_index":"sample-b","provider":"claude","model_quotas":%s}`, tc.Models))
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/auth-files" {
					json.NewEncoder(w).Encode(map[string]any{"files": append(raw.After, tc.Files...)})
					return
				}
				if tc.Name == "brokenBody" {
					w.Write([]byte("["))
					return
				}
				json.NewEncoder(w).Encode(append(raw.Rows, tc.Rows...))
			}))
			defer server.Close()
			p.URL = server.URL
			previous := settleProxy(c, nil, f.Before, tc.Prior, time.Now().UnixMilli())
			if tc.Enabled > 0 && len(previous.Snapshots) != 0 {
				t.Errorf("pre-enable snapshots: %d", len(previous.Snapshots))
			}
			s := State{Proxy: previous, LastQuotaMs: map[string]int64{}}
			if err := s.collectProxy(c, filepath.Join(dir, "state.json")); err != nil {
				t.Fatal(err)
			}
			if len(s.PendingUploads) != tc.Bursts {
				t.Fatalf("bursts: %d want %d", len(s.PendingUploads), tc.Bursts)
			}
			if tc.Snapshots == 0 {
				if s.Proxy != nil {
					t.Fatal("cursor retained")
				}
				return
			}
			if len(s.Proxy.Snapshots) != tc.Snapshots {
				t.Fatalf("snapshots: %d want %d", len(s.Proxy.Snapshots), tc.Snapshots)
			}
			n := 0
			for _, turns := range s.Proxy.Trailing {
				n += len(turns)
			}
			if n != tc.Trailing {
				t.Fatalf("trailing: %d", n)
			}
			if s.Proxy.DroppedRows != tc.Dropped {
				t.Fatalf("dropped: %d", s.Proxy.DroppedRows)
			}
			if tc.PlusInput > 0 && s.PendingUploads[tc.Bursts-1].Payload.DeltaInputTokens != int64(tc.PlusInput) {
				t.Fatal("valid usage lost")
			}
			if tc.Models != nil && s.PendingUploads[1].Payload.DeltaPct != 3 {
				t.Fatalf("tie delta: %v", s.PendingUploads[1].Payload.DeltaPct)
			}
		})
	}
}
