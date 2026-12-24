package auth

import (
	"context"
	"net/http"
	"strconv"
	"testing"
	"time"

	cliproxyexecutor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
)

func TestSoonestResetSelectorPicksEarliestWeeklyReset(t *testing.T) {
	now := time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)
	sel := &SoonestResetSelector{now: func() time.Time { return now }}

	later := &Auth{
		ID:       "acct-a-later",
		Provider: "codex",
		Quota: QuotaState{
			ObservedAt: now,
			Signals: map[string]string{
				"X-Codex-Secondary-Reset-At":     strconv.FormatInt(now.Add(4*24*time.Hour).Unix(), 10),
				"X-Codex-Secondary-Used-Percent": "80",
			},
		},
	}
	sooner := &Auth{
		ID:       "acct-b-sooner",
		Provider: "codex",
		Quota: QuotaState{
			ObservedAt: now,
			Signals: map[string]string{
				"X-Codex-Secondary-Reset-At":     strconv.FormatInt(now.Add(20*time.Hour).Unix(), 10),
				"X-Codex-Secondary-Used-Percent": "15",
			},
		},
	}

	picked, err := sel.Pick(context.Background(), "codex", "gpt-6.2-sol", cliproxyexecutor.Options{}, []*Auth{later, sooner})
	if err != nil {
		t.Fatalf("Pick() error = %v", err)
	}
	if picked.ID != "acct-b-sooner" {
		t.Fatalf("Pick() = %s, want acct-b-sooner", picked.ID)
	}
}

func TestSoonestResetSelectorRelativeSecondsAndClaude7d(t *testing.T) {
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	sel := &SoonestResetSelector{now: func() time.Time { return now }}

	// Codex relative seconds observed 1 hour ago
	codexA := &Auth{
		ID:       "codex-a",
		Provider: "codex",
		Quota: QuotaState{
			ObservedAt: now.Add(-1 * time.Hour),
			Signals: map[string]string{
				"X-Codex-Secondary-Reset-After-Seconds": strconv.Itoa(int((10 * time.Hour).Seconds())),
			},
		},
	}
	codexB := &Auth{
		ID:       "codex-b",
		Provider: "codex",
		Quota: QuotaState{
			ObservedAt: now,
			Signals: map[string]string{
				"X-Codex-Secondary-Reset-After-Seconds": strconv.Itoa(int((10 * time.Hour).Seconds())),
			},
		},
	}
	picked, err := sel.Pick(context.Background(), "codex", "gpt-6.2-sol", cliproxyexecutor.Options{}, []*Auth{codexB, codexA})
	if err != nil {
		t.Fatalf("Pick() error = %v", err)
	}
	if picked.ID != "codex-a" {
		t.Fatalf("Pick() = %s, want codex-a (observed earlier so resets 1h sooner)", picked.ID)
	}

	// Claude 7d unified reset
	claudeLater := &Auth{
		ID:       "claude-a",
		Provider: "claude",
		Quota: QuotaState{
			ObservedAt: now,
			Signals: map[string]string{
				"Anthropic-Ratelimit-Unified-7d-Reset": strconv.FormatInt(now.Add(72*time.Hour).Unix(), 10),
			},
		},
	}
	claudeSooner := &Auth{
		ID:       "claude-b",
		Provider: "claude",
		Quota: QuotaState{
			ObservedAt: now,
			Signals: map[string]string{
				"Anthropic-Ratelimit-Unified-7d-Reset": strconv.FormatInt(now.Add(12*time.Hour).Unix(), 10),
			},
		},
	}
	pickedClaude, err := sel.Pick(context.Background(), "claude", "claude-sonnet-4-6", cliproxyexecutor.Options{}, []*Auth{claudeLater, claudeSooner})
	if err != nil {
		t.Fatalf("Pick(claude) error = %v", err)
	}
	if pickedClaude.ID != "claude-b" {
		t.Fatalf("Pick(claude) = %s, want claude-b", pickedClaude.ID)
	}
}

func TestSoonestResetSelectorSkipsExhaustedAndIgnoresStaleReset(t *testing.T) {
	now := time.Now().UTC()
	sel := &SoonestResetSelector{now: func() time.Time { return now }}

	exhausted := &Auth{
		ID:          "acct-exhausted",
		Provider:    "codex",
		Unavailable: true,
		Quota: QuotaState{
			Exceeded:      true,
			NextRecoverAt: now.Add(2 * time.Hour),
			ObservedAt:    now,
			Signals: map[string]string{
				"X-Codex-Secondary-Reset-At": strconv.FormatInt(now.Add(2*time.Hour).Unix(), 10),
			},
		},
	}
	stale := &Auth{
		ID:       "acct-stale",
		Provider: "codex",
		Quota: QuotaState{
			ObservedAt: now.Add(-48 * time.Hour),
			Signals: map[string]string{
				"X-Codex-Secondary-Reset-At": strconv.FormatInt(now.Add(-1*time.Hour).Unix(), 10),
			},
		},
	}
	healthy := &Auth{
		ID:       "acct-healthy",
		Provider: "codex",
		Quota: QuotaState{
			ObservedAt: now,
			Signals: map[string]string{
				"X-Codex-Secondary-Reset-At": strconv.FormatInt(now.Add(36*time.Hour).Unix(), 10),
			},
		},
	}

	picked, err := sel.Pick(context.Background(), "codex", "gpt-6.2-sol", cliproxyexecutor.Options{}, []*Auth{exhausted, stale, healthy})
	if err != nil {
		t.Fatalf("Pick() error = %v", err)
	}
	if picked.ID != "acct-healthy" {
		t.Fatalf("Pick() = %s, want acct-healthy", picked.ID)
	}
}

func TestSoonestResetSelectorTieBreaksByHigherUsage(t *testing.T) {
	now := time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)
	sel := &SoonestResetSelector{now: func() time.Time { return now }}
	sameReset := strconv.FormatInt(now.Add(24*time.Hour).Unix(), 10)

	lowUsed := &Auth{
		ID:       "acct-a-low",
		Provider: "codex",
		Quota: QuotaState{
			ObservedAt: now,
			Signals: map[string]string{
				"X-Codex-Secondary-Reset-At":     sameReset,
				"X-Codex-Secondary-Used-Percent": "20",
			},
		},
	}
	highUsed := &Auth{
		ID:       "acct-b-high",
		Provider: "codex",
		Quota: QuotaState{
			ObservedAt: now,
			Signals: map[string]string{
				"X-Codex-Secondary-Reset-At":     sameReset,
				"X-Codex-Secondary-Used-Percent": "75",
			},
		},
	}

	picked, err := sel.Pick(context.Background(), "codex", "gpt-6.2-sol", cliproxyexecutor.Options{}, []*Auth{lowUsed, highUsed})
	if err != nil {
		t.Fatalf("Pick() error = %v", err)
	}
	if picked.ID != "acct-b-high" {
		t.Fatalf("Pick() = %s, want acct-b-high (drain more-used account first on equal reset)", picked.ID)
	}
}

func TestSoonestResetSelectorWithSessionAffinityPinsExistingSession(t *testing.T) {
	now := time.Now().UTC()
	base := &SoonestResetSelector{now: func() time.Time { return now }}
	affinity := NewSessionAffinitySelectorWithConfig(SessionAffinityConfig{
		Fallback: base,
		TTL:      time.Hour,
		RebindOn: SessionAffinityRebindOnAny,
	})

	acctA := &Auth{
		ID:       "acct-a",
		Provider: "codex",
		Quota: QuotaState{
			ObservedAt: now,
			Signals: map[string]string{
				"X-Codex-Secondary-Reset-At": strconv.FormatInt(now.Add(24*time.Hour).Unix(), 10),
			},
		},
	}
	acctB := &Auth{
		ID:       "acct-b",
		Provider: "codex",
		Quota: QuotaState{
			ObservedAt: now,
			Signals: map[string]string{
				"X-Codex-Secondary-Reset-At": strconv.FormatInt(now.Add(96*time.Hour).Unix(), 10),
			},
		},
	}

	sess1Opts := cliproxyexecutor.Options{
		Headers: http.Header{"X-Session-Id": []string{"sess-keep-cache"}},
	}
	firstPick, err := affinity.Pick(context.Background(), "codex", "gpt-6.2-sol", sess1Opts, []*Auth{acctA, acctB})
	if err != nil {
		t.Fatalf("first Pick() error = %v", err)
	}
	if firstPick.ID != "acct-a" {
		t.Fatalf("first Pick() = %s, want acct-a", firstPick.ID)
	}
	affinity.OnResult(Result{
		AuthID:   firstPick.ID,
		Provider: "codex",
		Model:    "gpt-6.2-sol",
		Success:  true,
		Options:  sess1Opts,
	})

	// Suppose acct-b now resets sooner than acct-a.
	acctB.Quota.Signals["X-Codex-Secondary-Reset-At"] = strconv.FormatInt(now.Add(6*time.Hour).Unix(), 10)

	// Existing session MUST stay pinned to acct-a to preserve Prompt Cache.
	secondPick, err := affinity.Pick(context.Background(), "codex", "gpt-6.2-sol", sess1Opts, []*Auth{acctA, acctB})
	if err != nil {
		t.Fatalf("second Pick() error = %v", err)
	}
	if secondPick.ID != "acct-a" {
		t.Fatalf("existing session Pick() = %s, want acct-a (session affinity must win)", secondPick.ID)
	}

	// Brand-new session picks acct-b because it now resets soonest.
	sess2Opts := cliproxyexecutor.Options{
		Headers: http.Header{"X-Session-Id": []string{"sess-new"}},
	}
	newPick, err := affinity.Pick(context.Background(), "codex", "gpt-6.2-sol", sess2Opts, []*Auth{acctA, acctB})
	if err != nil {
		t.Fatalf("new session Pick() error = %v", err)
	}
	if newPick.ID != "acct-b" {
		t.Fatalf("new session Pick() = %s, want acct-b", newPick.ID)
	}
}
