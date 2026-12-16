package main

import (
	"bytes"
	"cmp"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
)

var (
	bufPlannerResponse = []byte("PLANNER_RESPONSE")
	bufModel           = []byte("MODEL")
)

func isRelevantAgyLineBytes(lineBytes []byte) bool {
	return bytes.Contains(lineBytes, bufPlannerResponse) || bytes.Contains(lineBytes, bufModel)
}

type agyTranscriptLine struct {
	Source          string   `json:"source"`
	Type            string   `json:"type"`
	CreatedAt       *string  `json:"created_at"`
	Model           *string  `json:"model"`
	InputTokens     *float64 `json:"input_tokens"`
	CacheReadTokens *float64 `json:"cache_read_tokens"`
	OutputTokens    *float64 `json:"output_tokens"`
	ThinkingTokens  *float64 `json:"thinking_tokens"`
}

type agySettings struct {
	Model *string `json:"model"`
}

type agyUsageBucket struct {
	CamelFraction     *float64 `json:"remainingFraction"`
	CamelReset        *string  `json:"resetTime"`
	ID                *string  `json:"id"`
	RemainingFraction *float64 `json:"remaining_fraction"`
	ResetTime         *string  `json:"reset_time"`
}

type agyUsageGroup struct {
	Buckets []agyUsageBucket `json:"buckets"`
}

type agyUsageData struct {
	Plan   *string         `json:"plan"`
	Tier   *string         `json:"tier"`
	Groups []agyUsageGroup `json:"groups"`
}

type agyUsageCommand struct {
	Name string        `json:"name"`
	Data *agyUsageData `json:"data"`
}

type agyUsageOutput struct {
	Status  string           `json:"status"`
	Command *agyUsageCommand `json:"command"`
}

type agyQuotaLogEntry struct {
	DetectedPlanTier string  `json:"detected_plan_tier,omitempty"`
	Ts               string  `json:"ts"`
	WindowType       string  `json:"window_type"`
	UsedPercent      float64 `json:"used_percent"`
	ResetsAt         string  `json:"resets_at"`
	CliVersion       string  `json:"cli_version,omitempty"`
}

func mapAgyBucketWindow(lowerBucketID string) string {
	if lowerBucketID == "gemini-5h" || strings.HasSuffix(lowerBucketID, "-5h") {
		return "5h"
	}
	if lowerBucketID == "gemini-weekly" || strings.HasSuffix(lowerBucketID, "-weekly") || strings.HasSuffix(lowerBucketID, "-7d") {
		return "7d"
	}
	return ""
}

func agyTier(label string) string {
	normalized := strings.Join(strings.Fields(strings.NewReplacer("-", " ", "_", " ").Replace(strings.ToLower(strings.TrimSpace(label)))), " ")
	switch normalized {
	case "pro", "google ai pro":
		return "google_ai_pro_20"
	case "ultra 100", "ultra 5x", "google ai ultra 100", "google ai ultra 5x":
		return "google_ai_ultra_100"
	case "ultra 200", "ultra 20x", "google ai ultra 200", "google ai ultra 20x":
		return "google_ai_ultra_200"
	}
	return ""
}

type agyPlan struct {
	Tier  string `json:"tier"`
	Reset string `json:"reset"`
}

// The status payload also contains personal data. Only persist this allowlist.
func recordAgyPlan(dir string, input io.Reader) {
	var status struct {
		Plan  string                    `json:"plan_tier"`
		Quota map[string]agyUsageBucket `json:"quota"`
	}
	if json.NewDecoder(io.LimitReader(input, 1<<20)).Decode(&status) != nil {
		return
	}
	file := filepath.Join(dir, "agy-plan.json")
	if safePath(file) != nil {
		return
	}
	tier := agyTier(status.Plan)
	weekly := status.Quota["gemini-weekly"]
	reset := cmp.Or(weekly.ResetTime, weekly.CamelReset)
	if tier == "" || reset == nil {
		os.Remove(file)
		return
	}
	when, err := time.Parse(time.RFC3339, *reset)
	if err != nil {
		os.Remove(file)
		return
	}
	next := agyPlan{tier, when.UTC().Format(time.RFC3339Nano)}
	var prev agyPlan
	if readJSON(file, &prev) == nil && prev == next {
		return
	}
	tmp, err := os.CreateTemp(dir, ".agy-plan-*")
	if err != nil {
		return
	}
	defer os.Remove(tmp.Name())
	encoded, _ := json.Marshal(next)
	_, err = tmp.Write(encoded)
	if tmp.Close() == nil && err == nil {
		os.Rename(tmp.Name(), file)
	}
}

func matchingAgyPlan(dir string, groups []agyUsageGroup, now int64) string {
	var plan agyPlan
	if dir == "" || readJSON(filepath.Join(dir, "agy-plan.json"), &plan) != nil || !slices.Contains(providerPlans["antigravity"], plan.Tier) {
		return ""
	}
	reset, ok := parseTimestampMs(plan.Reset)
	if !ok || reset <= now {
		return ""
	}
	for _, g := range groups {
		for _, b := range g.Buckets {
			if b.ID != nil && *b.ID == "gemini-weekly" {
				if until, valid := parseTimestampMs(derefStr(cmp.Or(b.ResetTime, b.CamelReset))); valid && until == reset {
					return plan.Tier
				}
			}
		}
	}
	return ""
}

// parseAgyUsageOutput parses JSON from `agy usage --json` or
// `agy -p "/usage" --output-format json`, ignoring unused pools with epoch 1970 resets.
func parseAgyUsageOutput(jsonBytes []byte, observedAtIso, cliVersion, dir string) []Quota {
	var parsed agyUsageOutput
	if err := json.Unmarshal(jsonBytes, &parsed); err != nil {
		return nil
	}
	if parsed.Command == nil || parsed.Command.Data == nil {
		return nil
	}

	tsMs, ok := parseTimestampMs(observedAtIso)
	if !ok {
		return nil
	}
	label := parsed.Command.Data.Plan
	if label == nil {
		label = parsed.Command.Data.Tier
	}
	var plan string
	if label != nil {
		plan = agyTier(*label)
	} else {
		plan = matchingAgyPlan(dir, parsed.Command.Data.Groups, tsMs)
	}
	normVer := normalizeCliVersion(cliVersion)
	seenWindow := make(map[string]bool, 2)
	var snapshots []Quota

	for _, group := range parsed.Command.Data.Groups {
		for _, bucket := range group.Buckets {
			bucket.RemainingFraction = cmp.Or(bucket.RemainingFraction, bucket.CamelFraction)
			bucket.ResetTime = cmp.Or(bucket.ResetTime, bucket.CamelReset)
			if bucket.ID == nil || bucket.RemainingFraction == nil || bucket.ResetTime == nil {
				continue
			}
			if *bucket.RemainingFraction < 0 || *bucket.RemainingFraction > 1 {
				continue
			}
			lowerID := strings.ToLower(*bucket.ID)
			isPrimaryGemini := strings.HasPrefix(lowerID, "gemini-")
			windowType := mapAgyBucketWindow(lowerID)
			if windowType == "" {
				continue
			}
			if !isPrimaryGemini && seenWindow[windowType] {
				continue
			}

			resetMs, ok := parseTimestampMs(*bucket.ResetTime)
			if !ok || resetMs <= 0 {
				continue
			}

			usedPercent := clampRoundPercent((1 - *bucket.RemainingFraction) * 100)
			snapshots = append(snapshots, Quota{
				Provider:         "antigravity",
				TimestampMs:      tsMs,
				TimestampIso:     observedAtIso,
				WindowType:       windowType,
				UsedPercent:      usedPercent,
				ResetsAtIso:      formatUtcIsoMs(resetMs),
				CliVersion:       normVer,
				DetectedPlanTier: plan,
			})
			if isPrimaryGemini {
				seenWindow[windowType] = true
			}
		}
	}
	return snapshots
}

func agyToolRoot(home string) string {
	platform, arch := runtime.GOOS, runtime.GOARCH
	if platform == "windows" {
		platform = "win32"
	}
	if arch == "amd64" {
		arch = "x64"
	}
	return filepath.Join(home, ".t3", "tools", "antigravity-acp", platform+"-"+arch)
}

func resolveAgy() string {
	if bin, err := exec.LookPath("agy"); err == nil {
		return bin
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	root := agyToolRoot(home)
	var active struct {
		ReleaseID string `json:"releaseId"`
	}
	if readJSON(filepath.Join(root, "active.json"), &active) != nil || len(active.ReleaseID) != 64 {
		return ""
	}
	if _, err := hex.DecodeString(active.ReleaseID); err != nil {
		return ""
	}
	name := "agy"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	binary := filepath.Join(root, "versions", active.ReleaseID, name)
	if safePath(binary) != nil {
		return ""
	}
	bin, err := exec.LookPath(binary)
	if err != nil {
		return ""
	}
	return bin
}

// pollAgyUsageCli queries the local agy CLI for current quota usage and appends
// settled samples to quotaFilePath. Absent or failing CLIs are ignored cleanly;
// only safePath violations are returned as errors.
func pollAgyUsageCli(quotaFilePath string) error {
	if quotaFilePath == "" || strings.TrimSpace(os.Getenv("PATH")) == "" {
		return nil
	}
	if err := safePath(quotaFilePath); err != nil {
		return err
	}

	agyBin := resolveAgy()
	if agyBin == "" {
		return nil
	}

	nowIso := formatUtcIsoMs(time.Now().UnixMilli())

	var (
		verOut   []byte
		verErr   error
		usageOut []byte
		usageErr error
		wg       sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		verOut, verErr = backgroundCommand(ctx, agyBin, "--version").Output()
	}()
	go func() {
		defer wg.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		usageOut, usageErr = backgroundCommand(ctx, agyBin, "usage", "--json").Output()
	}()
	wg.Wait()

	cliVersion := "unknown"
	if verErr == nil {
		cliVersion = normalizeCliVersion(string(verOut))
	}

	stdout := usageOut
	if usageErr != nil {
		if errors.Is(usageErr, exec.ErrNotFound) || errors.Is(usageErr, os.ErrNotExist) {
			return nil
		}
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		fallbackOut, fallbackErr := backgroundCommand(ctx, agyBin, "-p", "/usage", "--output-format", "json").Output()
		cancel()
		if fallbackErr != nil {
			return nil
		}
		stdout = fallbackOut
	}

	quotas := parseAgyUsageOutput(stdout, nowIso, cliVersion, filepath.Dir(quotaFilePath))
	return appendAgyQuotas(quotaFilePath, quotas)
}

func appendAgyQuotas(quotaFilePath string, snapshots []Quota) error {
	if len(snapshots) == 0 {
		return nil
	}

	if err := safePath(quotaFilePath); err != nil {
		return err
	}
	if info, lerr := os.Lstat(quotaFilePath); lerr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(quotaFilePath), 0o755); err != nil {
		return nil
	}

	f, err := os.OpenFile(quotaFilePath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil
	}
	defer f.Close()

	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for _, s := range snapshots {
		if err := enc.Encode(agyQuotaLogEntry{
			Ts:               s.TimestampIso,
			WindowType:       s.WindowType,
			UsedPercent:      s.UsedPercent,
			ResetsAt:         s.ResetsAtIso,
			CliVersion:       s.CliVersion,
			DetectedPlanTier: s.DetectedPlanTier,
		}); err != nil {
			return nil
		}
	}
	_, _ = f.Write(buf.Bytes())
	return nil
}

func readDefaultAgyModel(settingsFilePath string) (string, error) {
	if settingsFilePath == "" {
		return "unknown", nil
	}
	if err := safePath(settingsFilePath); err != nil {
		return "unknown", err
	}
	info, err := os.Lstat(settingsFilePath)
	if err != nil {
		return "unknown", nil
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return "unknown", nil
	}

	f, err := os.Open(settingsFilePath)
	if err != nil {
		return "unknown", nil
	}
	defer f.Close()

	raw, err := io.ReadAll(io.LimitReader(f, 1<<20))
	if err != nil {
		return "unknown", nil
	}
	var settings agySettings
	if err := json.Unmarshal(raw, &settings); err != nil || settings.Model == nil {
		return "unknown", nil
	}
	return normalizeModelID(*settings.Model, "unknown"), nil
}

func processAgyTranscriptLine(line []byte, defaultModel string, turns *[]Turn) {
	var step agyTranscriptLine
	if err := json.Unmarshal(line, &step); err != nil {
		return
	}
	if (step.Type != "PLANNER_RESPONSE" && step.Source != "MODEL") || step.CreatedAt == nil {
		return
	}
	tsMs, ok := parseTimestampMs(*step.CreatedAt)
	if !ok {
		return
	}

	inputTokens := roundNonNegInt64(step.InputTokens)
	cachedTokens := roundNonNegInt64(step.CacheReadTokens)
	rawOutput := roundNonNegInt64(step.OutputTokens)
	reasoningTokens := roundNonNegInt64(step.ThinkingTokens)
	nonReasoningOutput := max(0, rawOutput-reasoningTokens)
	if inputTokens+cachedTokens+nonReasoningOutput+reasoningTokens <= 0 {
		return
	}

	*turns = append(*turns, Turn{
		Provider:         "antigravity",
		TimestampMs:      tsMs,
		TimestampIso:     formatUtcIsoMs(tsMs),
		Model:            normalizeModelID(derefStr(step.Model), defaultModel),
		ReasoningEffort:  "unknown",
		CliVersion:       "unknown",
		InputTokens:      inputTokens,
		CachedTokens:     cachedTokens,
		CacheWriteTokens: 0,
		OutputTokens:     nonReasoningOutput,
		ReasoningTokens:  reasoningTokens,
		Turns:            1,
	})
}

// T3 stores ACP transcripts separately. Never combine multiple managed profiles.
func managedBrain(home string) string {
	if home == "" {
		return ""
	}
	root := filepath.Join(home, ".t3", "userdata", "providers", "antigravity")
	entries, err := os.ReadDir(root)
	if err != nil {
		return ""
	}
	var brain string
	for _, e := range entries {
		if !e.IsDir() || len(e.Name()) != 64 {
			continue
		}
		if _, err := hex.DecodeString(e.Name()); err != nil {
			continue
		}
		if brain != "" {
			return ""
		}
		brain = filepath.Join(root, e.Name(), "antigravity-acp", "brain")
	}
	if resolved, err := filepath.EvalSymlinks(brain); err != nil || resolved != brain {
		return ""
	}
	return brain
}

// scanAntigravityLogs incrementally scans Antigravity conversation transcripts,
// preferring transcript_full.jsonl over transcript.jsonl per directory, and
// reads stored Antigravity quota snapshots.
func scanAntigravityLogs(
	p Paths,
	cursors *cursorStore,
	chunkBuf []byte,
) ([]Turn, []Quota, error) {
	var allTranscripts []string
	for _, root := range slices.Compact([]string{p.AntigravityBrainDir, managedBrain(p.HomeDir)}) {
		files, err := walkMatchingFiles(root, func(_ string, name string) bool { return name == "transcript_full.jsonl" || name == "transcript.jsonl" })
		if err != nil {
			return nil, nil, err
		}
		allTranscripts = append(allTranscripts, files...)
	}

	// Deduplicate per parent directory, preferring transcript_full.jsonl.
	byDir := make(map[string]string, len(allTranscripts))
	for _, fp := range allTranscripts {
		dir := filepath.Dir(fp)
		if _, exists := byDir[dir]; !exists || filepath.Base(fp) == "transcript_full.jsonl" {
			byDir[dir] = fp
		}
	}
	files := make([]string, 0, len(byDir))
	for _, fp := range byDir {
		files = append(files, fp)
	}
	slices.Sort(files)

	defaultModel := "unknown"
	if len(files) > 0 {
		var err error
		defaultModel, err = readDefaultAgyModel(p.AntigravitySettingsFile)
		if err != nil {
			return nil, nil, err
		}
	}

	var turns []Turn
	for _, filePath := range files {
		prev, _ := cursors.get(filePath)
		res, err := streamAppendedLines(
			filePath,
			prev.Offset,
			chunkBuf,
			nil,
			isRelevantAgyLineBytes,
			func(line []byte) {
				processAgyTranscriptLine(line, defaultModel, &turns)
			},
		)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, nil, err
		}
		if res.bytesRead == 0 {
			continue
		}

		cursors.set(Cursor{
			Path:      filePath,
			Offset:    res.nextOffset,
			InodeSize: res.fileSize,
		})
	}

	quotas, err := readStoredQuotaFile("antigravity", p.AntigravityQuotaFile, cursors, chunkBuf)
	if err != nil {
		return nil, nil, err
	}
	return turns, quotas, nil
}
