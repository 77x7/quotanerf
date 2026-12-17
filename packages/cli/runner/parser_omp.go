package main

// OMP (Oh My Pi, github.com/can1357/oh-my-pi) support. OMP can drive a ChatGPT
// subscription through Codex OAuth, so its turns spend the same Codex quota the
// Codex CLI reports. Only turns whose provider is exactly "openai-codex" count:
// "openai" (API key), "anthropic", "antigravity-cli" (already tracked through agy)
// and every other provider are BYOK or tracked elsewhere and are dropped.
//
// OMP keeps credentials in agent.db; QuotaNerf never opens it (see `forbidden`).
// Quota percentages come from OMP's own `omp usage --json` output instead.
//
// Pi (@mariozechner/pi-coding-agent), which OMP forked, writes the same session
// entries, so its sessions go through the same parser under the same allowlist.
// Pi has no usage command; its quota comes from the optional QuotaNerf Pi
// extension, which appends x-codex-* rate-limit headers to quota-pi.jsonl.

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"
)

var bufOpenAICodex = []byte(`"openai-codex"`)

// ompSeenLimit bounds the entry ids kept in state. Older entries are covered by
// State.OmpFloorMs instead, so the set only has to span recent sessions.
const ompSeenLimit = 2000

// OmpMark records one counted OMP session entry. OMP entry ids are 8 hex chars,
// unique only within a session, so the entry timestamp joins the key. Forks,
// branches and collab replicas copy entries verbatim (same id and timestamp), and
// OMP rewrites session files in place, so this key is what stops recounting.
type OmpMark struct {
	ID          string `json:"id"`
	TimestampMs int64  `json:"ts"`
}

type ompUsage struct {
	Input           *float64 `json:"input"`
	Output          *float64 `json:"output"`
	CacheRead       *float64 `json:"cacheRead"`
	CacheWrite      *float64 `json:"cacheWrite"`
	ReasoningTokens *float64 `json:"reasoningTokens"`
}

type ompMessage struct {
	Role     string    `json:"role"`
	Provider string    `json:"provider"`
	Model    string    `json:"model"`
	Usage    *ompUsage `json:"usage"`
}

// ompEntry covers the two OMP session entry types that carry model usage:
// `message` (assistant turns, usage nested in message) and `model_usage`
// (off-transcript calls such as title generation, usage at the top level).
type ompEntry struct {
	Type      string      `json:"type"`
	ID        string      `json:"id"`
	Timestamp string      `json:"timestamp"`
	Provider  string      `json:"provider"`
	Model     string      `json:"model"`
	Usage     *ompUsage   `json:"usage"`
	Message   *ompMessage `json:"message"`
}

// parseOmpEntry turns one OMP session line into a codex turn. Only assistant
// messages count: a `task` toolResult repeats its subagent's usage, and the
// subagent's own session file is scanned separately.
func parseOmpEntry(line []byte) (Turn, OmpMark, bool) {
	var e ompEntry
	if json.Unmarshal(line, &e) != nil || e.ID == "" {
		return Turn{}, OmpMark{}, false
	}
	provider, model, usage := e.Provider, e.Model, e.Usage
	switch e.Type {
	case "model_usage":
	case "message":
		if e.Message == nil || e.Message.Role != "assistant" {
			return Turn{}, OmpMark{}, false
		}
		provider, model, usage = e.Message.Provider, e.Message.Model, e.Message.Usage
	default:
		return Turn{}, OmpMark{}, false
	}
	if provider != "openai-codex" || usage == nil {
		return Turn{}, OmpMark{}, false
	}
	tsMs, ok := parseTimestampMs(e.Timestamp)
	if !ok {
		return Turn{}, OmpMark{}, false
	}
	// OMP's input already excludes cache reads and writes. Its output is the
	// Responses API output_tokens, which includes reasoning, so split them.
	output := roundNonNegInt64(usage.Output)
	reasoning := min(roundNonNegInt64(usage.ReasoningTokens), output)
	turn := Turn{
		Provider:         "codex",
		TimestampMs:      tsMs,
		TimestampIso:     formatUtcIsoMs(tsMs),
		Model:            normalizeModelID(model, "unknown"),
		ReasoningEffort:  "unknown",
		CliVersion:       "unknown",
		InputTokens:      roundNonNegInt64(usage.Input),
		CachedTokens:     roundNonNegInt64(usage.CacheRead),
		CacheWriteTokens: roundNonNegInt64(usage.CacheWrite),
		OutputTokens:     output - reasoning,
		ReasoningTokens:  reasoning,
		Turns:            1,
	}
	// Imported Codex sessions carry all-zero usage, so they stop here.
	if turn.InputTokens+turn.CachedTokens+turn.CacheWriteTokens+turn.OutputTokens+turn.ReasoningTokens <= 0 {
		return Turn{}, OmpMark{}, false
	}
	return turn, OmpMark{ID: e.ID, TimestampMs: tsMs}, true
}

// ompSeenStore is the bounded dedupe set plus a floor: entries at or before the
// floor were either counted or are too old to matter, so they are skipped.
type ompSeenStore struct {
	items   []OmpMark
	index   map[OmpMark]bool
	floorMs int64
}

func newOmpSeenStore(initial []OmpMark, floorMs int64) *ompSeenStore {
	s := &ompSeenStore{index: make(map[OmpMark]bool, len(initial)), floorMs: floorMs}
	for _, m := range initial {
		s.add(m)
	}
	return s
}

func (s *ompSeenStore) add(m OmpMark) bool {
	if m.TimestampMs <= s.floorMs || s.index[m] {
		return false
	}
	s.index[m] = true
	s.items = append(s.items, m)
	return true
}

// trim keeps the newest ompSeenLimit marks by timestamp and raises the floor to
// the newest evicted one, so the floor always sits below every retained mark.
func (s *ompSeenStore) trim() {
	if len(s.items) <= ompSeenLimit {
		return
	}
	slices.SortStableFunc(s.items, func(a, b OmpMark) int { return cmp.Compare(a.TimestampMs, b.TimestampMs) })
	cut := len(s.items) - ompSeenLimit
	s.floorMs = max(s.floorMs, s.items[cut-1].TimestampMs)
	s.items = slices.Clone(s.items[cut:])
}

// ompResumeOffset returns where to continue reading a session file. A clean
// cursor always sits just after a newline; any other byte there means OMP
// rewrote the file, so it is read again from the start and the seen set drops
// what was already counted.
func ompResumeOffset(filePath string, offset int64) int64 {
	if offset <= 0 || safePath(filePath) != nil {
		return max(offset, 0)
	}
	f, err := os.Open(filePath)
	if err != nil {
		return offset
	}
	defer f.Close()
	b := make([]byte, 1)
	if _, err := f.ReadAt(b, offset-1); err != nil || b[0] != '\n' {
		return 0
	}
	return offset
}

// piAgentDir is Pi's agent folder (@mariozechner/pi-coding-agent): PI_CODING_AGENT_DIR
// or ~/.pi/agent. It holds sessions/ and extensions/; QuotaNerf never opens its auth.json.
func piAgentDir(home string) string {
	return cmp.Or(os.Getenv("PI_CODING_AGENT_DIR"), filepath.Join(home, ".pi", "agent"))
}

// agentSessionDirs lists every OMP and Pi session root. OMP is a Pi fork and both
// write the same session entry format, so one parser and one dedupe set serve both.
// OMP roots: the default agent dir (or PI_CODING_AGENT_DIR), named profiles, and
// the XDG data layout that `omp config init-xdg` migrates to. Subagent sessions
// live in subfolders.
func agentSessionDirs(home string) []string {
	root := cmp.Or(os.Getenv("PI_CONFIG_DIR"), ".omp")
	if !filepath.IsAbs(root) {
		root = filepath.Join(home, root)
	}
	dirs := []string{
		filepath.Join(cmp.Or(os.Getenv("PI_CODING_AGENT_DIR"), filepath.Join(root, "agent")), "sessions"),
		filepath.Join(piAgentDir(home), "sessions"),
	}
	profiles, _ := filepath.Glob(filepath.Join(root, "profiles", "*", "agent", "sessions"))
	dirs = append(dirs, profiles...)
	// OMP follows the XDG default (~/.local/share) when XDG_DATA_HOME is unset, except on Windows.
	xdg := os.Getenv("XDG_DATA_HOME")
	if xdg == "" && runtime.GOOS != "windows" {
		xdg = filepath.Join(home, ".local", "share")
	}
	if xdg != "" {
		xdgProfiles, _ := filepath.Glob(filepath.Join(xdg, "omp", "profiles", "*", "sessions"))
		dirs = append(append(dirs, filepath.Join(xdg, "omp", "sessions")), xdgProfiles...)
	}
	slices.Sort(dirs)
	return slices.Compact(dirs)
}

// scanOmpLogs reads appended OMP and Pi session lines and returns new openai-codex turns.
func scanOmpLogs(roots []string, cursors *cursorStore, seen *ompSeenStore, chunkBuf []byte) ([]Turn, error) {
	var turns []Turn
	for _, root := range roots {
		files, err := walkMatchingFiles(root, func(_ string, name string) bool {
			return strings.HasSuffix(name, ".jsonl")
		})
		if err != nil {
			return nil, err
		}
		for _, filePath := range files {
			prev, _ := cursors.get(filePath)
			res, err := streamAppendedLines(filePath, ompResumeOffset(filePath, prev.Offset), chunkBuf, nil,
				func(line []byte) bool { return bytes.Contains(line, bufOpenAICodex) },
				func(line []byte) {
					if turn, mark, ok := parseOmpEntry(line); ok && seen.add(mark) {
						turns = append(turns, turn)
					}
				})
			if err != nil {
				if errors.Is(err, os.ErrNotExist) {
					continue
				}
				return nil, err
			}
			if res.bytesRead > 0 {
				cursors.set(Cursor{Path: filePath, Offset: res.nextOffset, InodeSize: res.fileSize})
			}
		}
	}
	seen.trim()
	return turns, nil
}

type ompUsageLimit struct {
	ID     string `json:"id"`
	Window *struct {
		DurationMs *float64 `json:"durationMs"`
		ResetsAt   *float64 `json:"resetsAt"`
	} `json:"window"`
	Amount struct {
		UsedFraction *float64 `json:"usedFraction"`
	} `json:"amount"`
}

type ompUsageReport struct {
	Provider  string          `json:"provider"`
	FetchedAt *float64        `json:"fetchedAt"`
	Limits    []ompUsageLimit `json:"limits"`
	Metadata  struct {
		PlanType *string `json:"planType"`
	} `json:"metadata"`
}

// parseOmpUsageOutput reads `omp usage --json` (UsageReport list from
// packages/ai/src/usage/openai-codex.ts). It keeps only the plan windows
// ("openai-codex:primary"/"openai-codex:secondary"), not Spark or spend caps.
// OMP can hold several Codex accounts; with more than one report there is no
// way to tell which account a turn used, so nothing is recorded.
func parseOmpUsageOutput(jsonBytes []byte) []Quota {
	var parsed struct {
		Reports []ompUsageReport `json:"reports"`
	}
	if json.Unmarshal(jsonBytes, &parsed) != nil {
		return nil
	}
	var report *ompUsageReport
	for i := range parsed.Reports {
		if parsed.Reports[i].Provider != "openai-codex" {
			continue
		}
		if report != nil {
			return nil
		}
		report = &parsed.Reports[i]
	}
	if report == nil || report.FetchedAt == nil || *report.FetchedAt <= 0 {
		return nil
	}
	tsMs := int64(*report.FetchedAt)
	tsIso := formatUtcIsoMs(tsMs)
	plan := mapCodexPlanType(report.Metadata.PlanType)
	seenWindow := make(map[string]bool, 2)
	var quotas []Quota
	for _, limit := range report.Limits {
		if limit.ID != "openai-codex:primary" && limit.ID != "openai-codex:secondary" {
			continue
		}
		used := limit.Amount.UsedFraction
		if limit.Window == nil || limit.Window.DurationMs == nil || limit.Window.ResetsAt == nil || used == nil || *used < 0 || *used > 1 || *limit.Window.ResetsAt <= 0 {
			continue
		}
		windowType := classifyWindowMinutes(*limit.Window.DurationMs / 60000)
		if windowType == "" || seenWindow[windowType] {
			continue
		}
		seenWindow[windowType] = true
		quotas = append(quotas, Quota{
			Provider:         "codex",
			TimestampMs:      tsMs,
			TimestampIso:     tsIso,
			WindowType:       windowType,
			UsedPercent:      clampRoundPercent(*used * 100),
			ResetsAtIso:      formatUtcIsoMs(int64(*limit.Window.ResetsAt)),
			DetectedPlanTier: plan,
		})
	}
	return quotas
}

// pollOmpUsageCli runs `omp usage --json` and appends Codex windows to
// quota-omp.jsonl, like pollAgyUsageCli. OMP reads its own credentials; QuotaNerf
// only sees the JSON it prints. Extensions stay off so no user code runs.
func pollOmpUsageCli(quotaFilePath string) error {
	if quotaFilePath == "" || strings.TrimSpace(os.Getenv("PATH")) == "" {
		return nil
	}
	if err := safePath(quotaFilePath); err != nil {
		return err
	}
	bin, err := exec.LookPath("omp")
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	out, err := backgroundCommand(ctx, bin, "usage", "--json", "--provider", "openai-codex", "--no-extensions").Output()
	if err != nil {
		return nil
	}
	return appendQuotaLog(quotaFilePath, parseOmpUsageOutput(out))
}
