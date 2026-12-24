package auth

import (
	"context"
	"math"
	"strconv"
	"strings"
	"time"

	cliproxyexecutor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
)

// SoonestResetSelector selects the available credential whose active quota window
// resets soonest so expiring subscription capacity is consumed before longer-lived
// quotas. Wrap with SessionAffinitySelector to keep active sessions pinned and
// avoid Prompt Cache thrashing.
type SoonestResetSelector struct {
	now func() time.Time
}

type soonestResetKey struct {
	hasReset  bool
	resetAt   time.Time
	hasUsed   bool
	usedRatio float64
	id        string
}

const soonestResetTieWindow = time.Minute

// Pick selects the highest-priority available auth with the earliest upcoming quota reset.
func (s *SoonestResetSelector) Pick(ctx context.Context, provider, model string, opts cliproxyexecutor.Options, auths []*Auth) (*Auth, error) {
	if isAntigravityPromptCacheKeepalive(provider, auths, opts) {
		return nil, unboundKeepaliveError()
	}
	now := time.Now()
	if s != nil && s.now != nil {
		now = s.now()
	}
	available, err := getSelectorAvailableAuths(ctx, auths, provider, model, now)
	if err != nil {
		return nil, err
	}
	available = preferCodexWebsocketAuths(ctx, provider, available)
	if len(available) == 1 {
		return available[0], nil
	}

	best := available[0]
	bestKey := extractSoonestResetKey(best, model, now)
	for i := 1; i < len(available); i++ {
		candidate := available[i]
		candidateKey := extractSoonestResetKey(candidate, model, now)
		if soonestResetBetter(candidateKey, bestKey) {
			best = candidate
			bestKey = candidateKey
		}
	}
	return best, nil
}

func soonestResetBetter(candidate, current soonestResetKey) bool {
	if candidate.hasReset != current.hasReset {
		return candidate.hasReset
	}
	if candidate.hasReset && current.hasReset {
		diff := candidate.resetAt.Sub(current.resetAt)
		if diff < -soonestResetTieWindow {
			return true
		}
		if diff > soonestResetTieWindow {
			return false
		}
	}
	if candidate.hasUsed != current.hasUsed {
		return candidate.hasUsed
	}
	if candidate.hasUsed && current.hasUsed && math.Abs(candidate.usedRatio-current.usedRatio) > 0.001 {
		return candidate.usedRatio > current.usedRatio
	}
	if candidate.hasReset && current.hasReset && !candidate.resetAt.Equal(current.resetAt) {
		return candidate.resetAt.Before(current.resetAt)
	}
	return candidate.id < current.id
}

func extractSoonestResetKey(auth *Auth, model string, now time.Time) soonestResetKey {
	key := soonestResetKey{}
	if auth == nil {
		return key
	}
	key.id = auth.ID

	quota := quotaStateForSelection(auth, model)
	if resetAt, ok := extractResetTimeFromQuota(quota, now); ok {
		key.hasReset = true
		key.resetAt = resetAt
	} else if resetAt, ok := extractResetTimeFromMap(auth.Attributes, now); ok {
		key.hasReset = true
		key.resetAt = resetAt
	} else if resetAt, ok := extractResetTimeFromAnyMap(auth.Metadata, now); ok {
		key.hasReset = true
		key.resetAt = resetAt
	} else if !quota.NextRecoverAt.IsZero() && quota.NextRecoverAt.After(now) {
		key.hasReset = true
		key.resetAt = quota.NextRecoverAt
	}

	if used, ok := extractUsedRatioFromSignals(quota.Signals); ok {
		key.hasUsed = true
		key.usedRatio = used
	}
	return key
}

func quotaStateForSelection(auth *Auth, model string) QuotaState {
	if auth == nil {
		return QuotaState{}
	}
	if model != "" && len(auth.ModelStates) > 0 {
		if ms := auth.ModelStates[model]; ms != nil && len(ms.Quota.Signals) > 0 {
			return ms.Quota
		}
		canonical := canonicalModelLookupKey(model)
		for key, ms := range auth.ModelStates {
			if ms != nil && len(ms.Quota.Signals) > 0 && canonicalModelLookupKey(key) == canonical {
				return ms.Quota
			}
		}
	}
	return auth.Quota
}

func extractResetTimeFromQuota(quota QuotaState, now time.Time) (time.Time, bool) {
	if len(quota.Signals) == 0 {
		return time.Time{}, false
	}
	baseTime := quota.ObservedAt
	if baseTime.IsZero() {
		baseTime = now
	}

	// Prefer weekly / secondary subscription windows first so expiring weekly
	// allowances are burned before accounts that reset later in the week.
	absoluteKeys := []string{
		"X-Codex-Secondary-Reset-At",
		"Anthropic-Ratelimit-Unified-7d-Reset",
		"Anthropic-Ratelimit-Unified-7d_oi-Reset",
	}
	for _, header := range absoluteKeys {
		if ts, ok := parseFutureTimestamp(lookupSignalCaseInsensitive(quota.Signals, header), now); ok {
			return ts, true
		}
	}
	if ts, ok := parseFutureRelativeSeconds(lookupSignalCaseInsensitive(quota.Signals, "X-Codex-Secondary-Reset-After-Seconds"), baseTime, now); ok {
		return ts, true
	}

	primaryAbsoluteKeys := []string{
		"X-Codex-Primary-Reset-At",
		"Anthropic-Ratelimit-Unified-5h-Reset",
		"Anthropic-Ratelimit-Unified-Reset",
	}
	for _, header := range primaryAbsoluteKeys {
		if ts, ok := parseFutureTimestamp(lookupSignalCaseInsensitive(quota.Signals, header), now); ok {
			return ts, true
		}
	}
	if ts, ok := parseFutureRelativeSeconds(lookupSignalCaseInsensitive(quota.Signals, "X-Codex-Primary-Reset-After-Seconds"), baseTime, now); ok {
		return ts, true
	}
	return time.Time{}, false
}

func extractResetTimeFromMap(values map[string]string, now time.Time) (time.Time, bool) {
	if len(values) == 0 {
		return time.Time{}, false
	}
	for _, key := range []string{"quota_reset_at", "quota-reset-at", "reset_at"} {
		if raw, ok := values[key]; ok {
			if ts, valid := parseFutureTimestamp(raw, now); valid {
				return ts, true
			}
		}
	}
	return time.Time{}, false
}

func extractResetTimeFromAnyMap(values map[string]any, now time.Time) (time.Time, bool) {
	if len(values) == 0 {
		return time.Time{}, false
	}
	for _, key := range []string{"quota_reset_at", "quota-reset-at", "reset_at"} {
		raw, ok := values[key]
		if !ok || raw == nil {
			continue
		}
		switch v := raw.(type) {
		case string:
			if ts, valid := parseFutureTimestamp(v, now); valid {
				return ts, true
			}
		case int64:
			if ts := time.Unix(v, 0); ts.After(now) {
				return ts, true
			}
		case int:
			if ts := time.Unix(int64(v), 0); ts.After(now) {
				return ts, true
			}
		case float64:
			if ts := time.Unix(int64(v), 0); ts.After(now) {
				return ts, true
			}
		}
	}
	return time.Time{}, false
}

func extractUsedRatioFromSignals(signals map[string]string) (float64, bool) {
	if len(signals) == 0 {
		return 0, false
	}
	for _, header := range []string{"X-Codex-Secondary-Used-Percent", "X-Codex-Primary-Used-Percent"} {
		if raw := lookupSignalCaseInsensitive(signals, header); raw != "" {
			if pct, err := strconv.ParseFloat(raw, 64); err == nil && pct >= 0 && pct <= 100 {
				return pct / 100.0, true
			}
		}
	}
	for _, header := range []string{"Anthropic-Ratelimit-Unified-7d-Utilization", "Anthropic-Ratelimit-Unified-5h-Utilization"} {
		if raw := lookupSignalCaseInsensitive(signals, header); raw != "" {
			if ratio, err := strconv.ParseFloat(raw, 64); err == nil && ratio >= 0 {
				if ratio > 1 && ratio <= 100 {
					ratio /= 100.0
				}
				if ratio <= 1 {
					return ratio, true
				}
			}
		}
	}
	return 0, false
}

func lookupSignalCaseInsensitive(signals map[string]string, target string) string {
	if val, ok := signals[target]; ok {
		return strings.TrimSpace(val)
	}
	for key, val := range signals {
		if strings.EqualFold(strings.TrimSpace(key), target) {
			return strings.TrimSpace(val)
		}
	}
	return ""
}

func parseFutureTimestamp(raw string, now time.Time) (time.Time, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}, false
	}
	if sec, err := strconv.ParseInt(raw, 10, 64); err == nil && sec > 0 {
		ts := time.Unix(sec, 0).UTC()
		if ts.After(now) {
			return ts, true
		}
		return time.Time{}, false
	}
	if ts, err := time.Parse(time.RFC3339, raw); err == nil {
		if ts.After(now) {
			return ts.UTC(), true
		}
		return time.Time{}, false
	}
	if ts, err := time.Parse(time.RFC3339Nano, raw); err == nil {
		if ts.After(now) {
			return ts.UTC(), true
		}
		return time.Time{}, false
	}
	return time.Time{}, false
}

func parseFutureRelativeSeconds(raw string, base, now time.Time) (time.Time, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}, false
	}
	sec, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || sec <= 0 {
		return time.Time{}, false
	}
	ts := base.Add(time.Duration(sec) * time.Second).UTC()
	if ts.After(now) {
		return ts, true
	}
	return time.Time{}, false
}
