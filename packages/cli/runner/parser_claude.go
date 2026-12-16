package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
)

var (
	vertexModel  = regexp.MustCompile("^claude-.*@[0-9]{8}$")
	bufAssistant = []byte("assistant")
	bufUsage     = []byte("usage")
)

func isRelevantClaudeLineBytes(lineBytes []byte) bool {
	return bytes.Contains(lineBytes, bufAssistant) && bytes.Contains(lineBytes, bufUsage)
}

type claudeUsage struct {
	InputTokens              *float64 `json:"input_tokens"`
	CacheReadInputTokens     *float64 `json:"cache_read_input_tokens"`
	CacheCreationInputTokens *float64 `json:"cache_creation_input_tokens"`
	OutputTokens             *float64 `json:"output_tokens"`
}

type claudeMessage struct {
	StopReason json.RawMessage `json:"stop_reason"`
	ID         *string         `json:"id"`
	Model      *string         `json:"model"`
	Usage      *claudeUsage    `json:"usage"`
}

type claudeProjectLine struct {
	RequestID string         `json:"requestId"`
	Type      string         `json:"type"`
	Timestamp *string        `json:"timestamp"`
	Version   *string        `json:"version"`
	Message   *claudeMessage `json:"message"`
}

type pendingClaudeSnapshot struct {
	messageID        string
	timestampMs      int64
	timestampIso     string
	model            string
	cliVersion       string
	inputTokens      int64
	cachedTokens     int64
	cacheWriteTokens int64
	outputTokens     int64
}

func processClaudeLine(
	line []byte,
	filePath string,
	batchBest map[string]pendingClaudeSnapshot,
	batchOrder *[]string,
	anonymousIndex *int,
) {
	var rec claudeProjectLine
	if err := json.Unmarshal(line, &rec); err != nil {
		return
	}
	if rec.Type != "assistant" || rec.Message == nil || rec.Message.Usage == nil || rec.Timestamp == nil {
		return
	}

	tsMs, ok := parseTimestampMs(*rec.Timestamp)
	if !ok {
		return
	}

	usage := rec.Message.Usage
	req := strings.TrimSpace(rec.RequestID)
	if strings.Contains(req, "_vrtx_") || strings.Contains(derefStr(rec.Message.ID), "_vrtx_") || vertexModel.MatchString(derefStr(rec.Message.Model)) {
		return
	}
	if string(rec.Message.StopReason) == "null" && usage.InputTokens != nil && *usage.InputTokens > 0 && usage.OutputTokens != nil && *usage.OutputTokens == 0 && usage.CacheReadInputTokens == nil && usage.CacheCreationInputTokens == nil {
		return
	}
	inputTokens := roundNonNegInt64(usage.InputTokens)
	cachedTokens := roundNonNegInt64(usage.CacheReadInputTokens)
	cacheWriteTokens := roundNonNegInt64(usage.CacheCreationInputTokens)
	outputTokens := roundNonNegInt64(usage.OutputTokens)
	if inputTokens+cachedTokens+cacheWriteTokens+outputTokens <= 0 {
		return
	}

	var msgID string
	if rec.Message.ID != nil && *rec.Message.ID != "" {
		msgID = *rec.Message.ID
		if req != "" {
			msgID += ":" + req
		}
	} else {
		msgID = fmt.Sprintf("%s#%d", filePath, *anonymousIndex)
		*anonymousIndex++
	}

	existing, exists := batchBest[msgID]
	if !exists || outputTokens >= existing.outputTokens {
		if !exists {
			*batchOrder = append(*batchOrder, msgID)
		}
		batchBest[msgID] = pendingClaudeSnapshot{
			messageID:        msgID,
			timestampMs:      tsMs,
			timestampIso:     formatUtcIsoMs(tsMs),
			model:            normalizeModelID(derefStr(rec.Message.Model), "unknown"),
			cliVersion:       normalizeCliVersion(derefStr(rec.Version)),
			inputTokens:      inputTokens,
			cachedTokens:     cachedTokens,
			cacheWriteTokens: cacheWriteTokens,
			outputTokens:     outputTokens,
		}
	}
}

func applyClaudeWatermarks(
	batchBest map[string]pendingClaudeSnapshot,
	batchOrder []string,
	watermarks *watermarkStore,
	turns *[]Turn,
) {
	for _, msgID := range batchOrder {
		snap := batchBest[msgID]
		prevMark, hasPrev := watermarks.get(msgID)

		deltaInput := max(0, snap.inputTokens-prevMark.InputTokens)
		deltaCached := max(0, snap.cachedTokens-prevMark.CachedTokens)
		deltaWrite := max(0, snap.cacheWriteTokens-prevMark.CacheWriteTokens)
		deltaOutput := max(0, snap.outputTokens-prevMark.OutputTokens)

		if deltaInput+deltaCached+deltaWrite+deltaOutput > 0 {
			turnCount := int64(1)
			if hasPrev {
				turnCount = 0
			}
			*turns = append(*turns, Turn{
				Provider:         "claude",
				TimestampMs:      snap.timestampMs,
				TimestampIso:     snap.timestampIso,
				Model:            snap.model,
				ReasoningEffort:  "unknown",
				CliVersion:       snap.cliVersion,
				InputTokens:      deltaInput,
				CachedTokens:     deltaCached,
				CacheWriteTokens: deltaWrite,
				OutputTokens:     deltaOutput,
				ReasoningTokens:  0,
				Turns:            turnCount,
			})
		}

		watermarks.set(Watermark{
			MessageID:        snap.messageID,
			InputTokens:      snap.inputTokens,
			CachedTokens:     snap.cachedTokens,
			CacheWriteTokens: snap.cacheWriteTokens,
			OutputTokens:     snap.outputTokens,
		})
	}
}

// scanClaudeLogs incrementally scans Claude Code project JSONL logs, deduplicating
// streaming assistant snapshots by message.id and reading Claude's stored quota log.
func scanClaudeLogs(
	projectsDir, quotaFilePath string,
	cursors *cursorStore,
	watermarks *watermarkStore,
	chunkBuf []byte,
) ([]Turn, []Quota, error) {
	files, err := walkMatchingFiles(projectsDir, func(_ string, name string) bool {
		return strings.HasSuffix(name, ".jsonl")
	})
	if err != nil {
		return nil, nil, err
	}

	var turns []Turn
	for _, filePath := range files {
		prev, _ := cursors.get(filePath)
		batchBest := make(map[string]pendingClaudeSnapshot)
		var batchOrder []string
		anonymousIndex := 0

		res, err := streamAppendedLines(
			filePath,
			prev.Offset,
			chunkBuf,
			nil,
			isRelevantClaudeLineBytes,
			func(line []byte) {
				processClaudeLine(line, filePath, batchBest, &batchOrder, &anonymousIndex)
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

		applyClaudeWatermarks(batchBest, batchOrder, watermarks, &turns)

		cursors.set(Cursor{
			Path:      filePath,
			Offset:    res.nextOffset,
			InodeSize: res.fileSize,
		})
	}

	quotas, err := readStoredQuotaFile("claude", quotaFilePath, cursors, chunkBuf)
	if err != nil {
		return nil, nil, err
	}
	return turns, quotas, nil
}
