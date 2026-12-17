package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"
)

type proxyConfig struct {
	EnabledAt int64  `json:"enabled_at"`
	URL       string `json:"url"`
	KeyFile   string `json:"key_file"`
	Retention int64  `json:"retention_seconds"`
}

type proxyCursor struct {
	DroppedRows int               `json:"dropped_rows"`
	Checked     int64             `json:"checked_ms"`
	Snapshots   map[string]Quota  `json:"snapshots"`
	Trailing    map[string][]Turn `json:"trailing"`
	Preview     []Entry           `json:"preview"`
}

type proxyAccount struct {
	AuthIndex string `json:"auth_index"`
	Type      string
	Provider  string
	Disabled  bool
	IDToken   struct {
		Plan string `json:"plan_type"`
	} `json:"id_token"`
	Models map[string]json.RawMessage `json:"model_quotas"`
}

type proxyModel struct {
	Observed string `json:"observed_at"`
	Signals  map[string]string
}

type proxyUsage struct {
	AuthIndex string `json:"auth_index"`
	Timestamp string
	Model     string
	Failed    bool
	Effort    string `json:"reasoning_effort"`
	Tokens    *struct {
		Input     *int64 `json:"input_tokens"`
		Output    *int64 `json:"output_tokens"`
		Reasoning int64  `json:"reasoning_tokens"`
		Cached    int64  `json:"cached_tokens"`
		Read      *int64 `json:"cache_read_tokens"`
		Write     int64  `json:"cache_creation_tokens"`
	}
	Breakdown *struct {
		Version      *int   `json:"schema_version"`
		Unclassified *int64 `json:"unclassified_tokens"`
		Input        struct {
			Uncached *int64 `json:"uncached_tokens"`
			Read     *int64 `json:"cache_read_tokens"`
			Write    *int64 `json:"cache_write_tokens"`
		}
		Output struct {
			Visible   *int64 `json:"non_reasoning_tokens"`
			Reasoning *int64 `json:"reasoning_tokens"`
		}
	} `json:"token_breakdown"`
}

func (a proxyAccount) snapshots(c Config) map[string]Quota {
	latest := map[string]Quota{}
	provider := a.Type
	if provider == "" {
		provider = a.Provider
	}
	if provider != "codex" && provider != "claude" {
		return latest
	}
	// Equal timestamps keep the lexicographically first model.
	names := make([]string, 0, len(a.Models))
	for name := range a.Models {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		var model proxyModel
		if json.Unmarshal(a.Models[name], &model) != nil {
			continue
		}
		ms, ok := parseTimestampMs(model.Observed)
		if !ok || ms < c.Proxy.EnabledAt {
			continue
		}
		h := map[string]string{}
		for k, v := range model.Signals {
			h[strings.ToLower(k)] = strings.TrimSpace(v)
		}
		slots := []string{"5h", "7d"}
		tier := c.PlanTiers["claude"]
		if provider == "codex" {
			slots = []string{"primary", "secondary"}
			plan := h["x-codex-plan-type"]
			if plan == "" {
				plan = a.IDToken.Plan
			}
			tier = mapCodexPlanType(&plan)
		}
		if !slices.Contains(providerPlans[provider], tier) {
			continue
		}
		for _, slot := range slots {
			window := slot
			prefix := "anthropic-ratelimit-unified-" + slot
			used, reset, scale := prefix+"-utilization", prefix+"-reset", 100.0
			if provider == "codex" {
				prefix = "x-codex-" + slot
				minutes, _ := strconv.ParseFloat(h[prefix+"-window-minutes"], 64)
				window = classifyWindowMinutes(minutes)
				used, reset, scale = prefix+"-used-percent", prefix+"-reset-at", 1
			}
			pct, e1 := strconv.ParseFloat(h[used], 64)
			pct *= scale
			seconds, e2 := strconv.ParseInt(h[reset], 10, 64)
			if e1 != nil || e2 != nil || !(pct >= 0 && pct <= 100) || seconds >= 1e10 || seconds <= ms/1000 || window == "" || latest[window].TimestampMs >= ms {
				continue
			}
			latest[window] = Quota{Provider: provider, WindowType: window, DetectedPlanTier: tier, UsedPercent: pct, TimestampMs: ms, TimestampIso: formatUtcIsoMs(ms), ResetsAtIso: formatUtcIsoMs(seconds * 1000)}
		}
	}
	return latest
}

func (u proxyUsage) hasRequiredFields() bool {
	t, b := u.Tokens, u.Breakdown
	if u.Timestamp == "" || u.Model == "" || t == nil || t.Input == nil || t.Output == nil {
		return false
	}
	return b == nil || (b.Version != nil && b.Unclassified != nil && b.Input.Uncached != nil &&
		b.Input.Read != nil && b.Input.Write != nil && b.Output.Visible != nil && b.Output.Reasoning != nil)
}

func (u proxyUsage) turn(provider string) (Turn, bool) {
	t, b := u.Tokens, u.Breakdown
	ms, ok := parseTimestampMs(u.Timestamp)
	if !ok || !u.hasRequiredFields() {
		return Turn{}, false
	}
	cached, write, reasoning := t.Cached, t.Write, t.Reasoning
	if t.Read != nil {
		cached = *t.Read
	}
	input, output := *t.Input, *t.Output-reasoning
	if provider == "codex" {
		input -= cached + write
	}
	if b != nil && *b.Version == 2 {
		if *b.Unclassified > 0 {
			return Turn{}, false
		}
		input, cached, write = *b.Input.Uncached, *b.Input.Read, *b.Input.Write
		output, reasoning = *b.Output.Visible, *b.Output.Reasoning
	}
	if min(input, cached, write, output, reasoning) < 0 || input+cached+write+output+reasoning <= 0 {
		return Turn{}, false
	}

	return Turn{Provider: provider, TimestampMs: ms, TimestampIso: formatUtcIsoMs(ms), Model: normalizeModelID(u.Model, "unknown"), ReasoningEffort: normalizeReasoningEffort(u.Effort), CliVersion: "unknown", Turns: 1, InputTokens: input, CachedTokens: cached, CacheWriteTokens: write, OutputTokens: output, ReasoningTokens: reasoning}, true
}

func settleProxy(c Config, prev *proxyCursor, files []proxyAccount, rows []json.RawMessage, now int64) *proxyCursor {
	next := &proxyCursor{Checked: now, Snapshots: map[string]Quota{}, Trailing: map[string][]Turn{}, Preview: []Entry{}}
	continuous := prev != nil && now >= prev.Checked && now-prev.Checked <= c.Proxy.Retention*1000
	usage := map[string][]proxyUsage{}
	incomplete := map[string]bool{}
	for _, raw := range rows {
		// Unmarshal may partially fill a struct on type errors. Recover the
		// routing fields separately so a bad row still marks its account.
		var u proxyUsage
		err := json.Unmarshal(raw, &u)
		if err != nil {
			var route struct {
				AuthIndex string `json:"auth_index"`
				Timestamp string
			}
			_ = json.Unmarshal(raw, &route)
			u.AuthIndex, u.Timestamp = route.AuthIndex, route.Timestamp
		}
		if ms, ok := parseTimestampMs(u.Timestamp); ok && ms < c.Proxy.EnabledAt {
			continue
		}
		if u.AuthIndex == "" {
			next.DroppedRows++
			continue
		}
		if err != nil || !u.hasRequiredFields() {
			incomplete[u.AuthIndex] = true
			continue
		}
		if !u.Failed {
			usage[u.AuthIndex] = append(usage[u.AuthIndex], u)
		}
	}
	for _, file := range files {
		if file.Disabled || file.AuthIndex == "" {
			continue
		}
		windows := file.snapshots(c)
		for _, window := range []string{"5h", "7d"} {
			q, ok := windows[window]
			if !ok {
				continue
			}
			id := fmt.Sprintf("%x", sha256.Sum256([]byte(q.Provider+":"+file.AuthIndex+":"+window)))
			var old Quota
			var turns []Turn
			if continuous {
				old = prev.Snapshots[id]
				turns = prev.Trailing[id]
			}
			partial := incomplete[file.AuthIndex]
			for _, row := range usage[file.AuthIndex] {
				t, ok := row.turn(q.Provider)
				if !ok {
					partial = true
					continue
				}
				turns = append(turns, t)
			}
			next.Snapshots[id] = q
			interval := []Turn{}
			for _, t := range turns {
				if t.TimestampMs > q.TimestampMs {
					if t.TimestampMs >= now-(3*time.Hour).Milliseconds() {
						next.Trailing[id] = append(next.Trailing[id], t)
					}
				} else if t.TimestampMs > old.TimestampMs {
					interval = append(interval, t)
				}
			}
			if partial || old.TimestampMs < c.Proxy.EnabledAt || old.Provider == "" || old.TimestampMs >= q.TimestampMs || len(interval) == 0 {
				continue
			}
			// Keep plan overrides from replacing the account's observed Codex tier.
			batch := State{}
			batch.settle(Config{MachineID: c.MachineID}, interval, []Quota{old, q})
			for _, entry := range batch.PendingUploads {
				if !entry.Payload.valid() {
					continue
				}
				entry.Key = "proxy:" + id + ":" + entry.Key
				next.Preview = append(next.Preview, entry)
			}
		}
	}
	return next
}

var errProxy = errors.New("CLIProxyAPI collection failed. Check management access and queue settings")

func (s *State) collectProxy(c Config, statePath string) error {
	p := c.Proxy
	base, err := url.Parse(p.URL)
	if err != nil || base.Hostname() == "" || base.User != nil || base.RawQuery != "" || base.Fragment != "" || p.Retention < 900 || p.Retention > 3600 || safePath(p.KeyFile) != nil {
		return errProxy
	}
	local := slices.Contains([]string{"127.0.0.1", "localhost", "::1"}, base.Hostname())
	if base.Scheme != "https" && !(local && base.Scheme == "http") {
		return errProxy
	}
	data, err := os.ReadFile(p.KeyFile)
	key := bytes.TrimSpace(data)
	if err != nil || len(key) == 0 || bytes.ContainsAny(key, "\r\n") {
		return errProxy
	}
	client := http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	get := func(endpoint string, target any) error {
		req, err := http.NewRequest("GET", strings.TrimRight(p.URL, "/")+endpoint, nil)
		if err != nil {
			return errProxy
		}
		req.Header.Set("Authorization", "Bearer "+string(key))
		res, err := client.Do(req)
		if err != nil {
			return errProxy
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			return errProxy
		}
		body, err := io.ReadAll(res.Body)
		if err != nil || bytes.Contains(body, key) || json.Unmarshal(body, target) != nil {
			return errProxy
		}
		return nil
	}
	var auth struct{ Files []json.RawMessage }
	if get("/auth-files", &auth) != nil || auth.Files == nil {
		return errProxy
	}
	files := make([]proxyAccount, 0, len(auth.Files))
	for _, raw := range auth.Files {
		var file proxyAccount
		if json.Unmarshal(raw, &file) == nil {
			files = append(files, file)
		}
	}
	// Invalidate before the destructive read, even if saving the new cursor later fails.
	prev := s.Proxy
	s.Proxy = nil
	if prev != nil {
		if err := saveJSON(statePath, s); err != nil {
			return err
		}
	}
	now := time.Now().UnixMilli()
	var rows []json.RawMessage
	if get("/usage-queue?count=10000", &rows) != nil || rows == nil || len(rows) >= 10000 {
		return nil
	}
	s.Proxy = settleProxy(c, prev, files, rows, now)
	for _, q := range s.Proxy.Snapshots {
		s.LastQuotaMs[q.Provider] = max(s.LastQuotaMs[q.Provider], q.TimestampMs)
	}
	for _, entry := range s.Proxy.Preview {
		if !slices.Contains(s.EmittedBurstKeys, entry.Key) {
			s.PendingUploads = append(s.PendingUploads, entry)
			s.EmittedBurstKeys = append(s.EmittedBurstKeys, entry.Key)
		}
	}
	return nil
}
