package monitoring

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/app"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/config"
	sqliterepo "github.com/seakee/cpa-manager-plus/apps/manager-server/internal/repository/sqlite"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/security"
	adminauthsvc "github.com/seakee/cpa-manager-plus/apps/manager-server/internal/service/adminauth"
	monitoringsvc "github.com/seakee/cpa-manager-plus/apps/manager-server/internal/service/monitoring"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/service/quotasnapshot"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/store"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/usage"
)

func TestHandleAccountHistoryRejectsUnknownTargetFields(t *testing.T) {
	st := newHandlerTestStore(t)
	const adminKey = "cpamp_test_key"
	credential, err := security.NewAdminCredential(adminKey, "test")
	if err != nil {
		t.Fatalf("create admin credential: %v", err)
	}
	if err := st.SaveAdminCredential(context.Background(), credential); err != nil {
		t.Fatalf("save admin credential: %v", err)
	}
	handler := &Handler{App: &app.Context{
		AdminAuthService:  adminauthsvc.New(config.Config{}, st),
		MonitoringService: monitoringsvc.New(st),
	}}
	req := httptest.NewRequest(
		http.MethodPost,
		"/v0/management/monitoring/account-history",
		bytes.NewBufferString(`{"accounts":[{"source_hash":"source-only"}]}`),
	)
	req.Header.Set("Authorization", "Bearer "+adminKey)
	recorder := httptest.NewRecorder()

	handler.Handle(recorder, req)

	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status = %d body = %s", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), "source_hash") {
		t.Fatalf("body = %s", recorder.Body.String())
	}
}

func TestHandleAccountWindowUsageRejectsUnknownTargetFields(t *testing.T) {
	st := newHandlerTestStore(t)
	const adminKey = "cpamp_test_key"
	credential, err := security.NewAdminCredential(adminKey, "test")
	if err != nil {
		t.Fatalf("create admin credential: %v", err)
	}
	if err := st.SaveAdminCredential(context.Background(), credential); err != nil {
		t.Fatalf("save admin credential: %v", err)
	}
	handler := &Handler{App: &app.Context{
		AdminAuthService:  adminauthsvc.New(config.Config{}, st),
		MonitoringService: monitoringsvc.New(st),
	}}
	req := httptest.NewRequest(
		http.MethodPost,
		"/v0/management/monitoring/account-window-usage",
		bytes.NewBufferString(`{"windows":[{"row_key":"row-1","window_key":"5h","from_ms":1,"to_ms":2,"source_hash":"source-only"}]}`),
	)
	req.Header.Set("Authorization", "Bearer "+adminKey)
	recorder := httptest.NewRecorder()

	handler.Handle(recorder, req)

	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status = %d body = %s", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), "source_hash") {
		t.Fatalf("body = %s", recorder.Body.String())
	}
}

func TestValidateAccountWindowUsageRequiresCredentialIdentity(t *testing.T) {
	base := monitoringsvc.AccountWindowUsageTarget{
		RowKey:           "row-1",
		ProviderWindowID: "weekly",
		FromMS:           1,
		ToMS:             2,
	}
	weak := base
	weak.AccountSnapshot = "legacy@example.com"
	weak.AuthIndex = "auth-legacy"
	if err := validateAccountWindowUsageRequest(monitoringsvc.AccountWindowUsageRequest{Windows: []monitoringsvc.AccountWindowUsageTarget{weak}}); err == nil || !strings.Contains(err.Error(), "credential identity") {
		t.Fatalf("weak identity error = %v", err)
	}

	for name, mutate := range map[string]func(*monitoringsvc.AccountWindowUsageTarget){
		"auth file": func(target *monitoringsvc.AccountWindowUsageTarget) {
			target.AuthFileSnapshot = "credential.json"
			target.AuthProviderSnapshot = "codex"
		},
		"legacy file source": func(target *monitoringsvc.AccountWindowUsageTarget) {
			target.Source = "credential.json"
			target.AuthProviderSnapshot = "codex"
		},
		"provider auth index": func(target *monitoringsvc.AccountWindowUsageTarget) {
			target.AuthProviderSnapshot = "codex"
			target.AuthIndex = "auth-1"
		},
	} {
		t.Run(name, func(t *testing.T) {
			target := base
			mutate(&target)
			if err := validateAccountWindowUsageRequest(monitoringsvc.AccountWindowUsageRequest{Windows: []monitoringsvc.AccountWindowUsageTarget{target}}); err != nil {
				t.Fatalf("valid credential identity rejected: %v", err)
			}
		})
	}

	for name, mutate := range map[string]func(*monitoringsvc.AccountWindowUsageTarget){
		"auth file without provider": func(target *monitoringsvc.AccountWindowUsageTarget) {
			target.AuthFileSnapshot = "credential.json"
		},
		"legacy file source without provider": func(target *monitoringsvc.AccountWindowUsageTarget) {
			target.Source = "credential.json"
		},
	} {
		t.Run(name, func(t *testing.T) {
			target := base
			mutate(&target)
			if err := validateAccountWindowUsageRequest(monitoringsvc.AccountWindowUsageRequest{Windows: []monitoringsvc.AccountWindowUsageTarget{target}}); err == nil || !strings.Contains(err.Error(), "auth_provider_snapshot") {
				t.Fatalf("providerless file identity error = %v", err)
			}
		})
	}
}

func TestHandleAccountHistoryValidatesRowKeysAndTargets(t *testing.T) {
	testCases := []struct {
		name        string
		body        string
		wantMessage string
	}{
		{
			name:        "missing row key",
			body:        `{"accounts":[{"auth_file_snapshot":"credential.json","auth_index":"auth-1"}]}`,
			wantMessage: "row_key is required",
		},
		{
			name:        "duplicate row key",
			body:        `{"accounts":[{"row_key":"row-1","auth_index":"auth-1"},{"row_key":"row-1","auth_index":"auth-2"}]}`,
			wantMessage: "row_key must be unique",
		},
		{
			name:        "missing target",
			body:        `{"accounts":[{"row_key":"row-1"}]}`,
			wantMessage: "at least one account target field is required",
		},
		{
			name:        "file target missing provider",
			body:        `{"accounts":[{"row_key":"row-1","auth_file_snapshot":"credential.json","auth_index":"auth-1"}]}`,
			wantMessage: "auth_provider_snapshot is required for file account targets",
		},
		{
			name:        "legacy file source missing provider",
			body:        `{"accounts":[{"row_key":"row-1","source":"credential.json","auth_index":"auth-1"}]}`,
			wantMessage: "auth_provider_snapshot is required for file account targets",
		},
	}

	for _, testCase := range testCases {
		t.Run(testCase.name, func(t *testing.T) {
			recorder := executeAuthorizedMonitoringRequest(
				t,
				"/v0/management/monitoring/account-history",
				testCase.body,
			)
			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("status = %d body = %s", recorder.Code, recorder.Body.String())
			}
			if !strings.Contains(recorder.Body.String(), testCase.wantMessage) {
				t.Fatalf("body = %s, want %q", recorder.Body.String(), testCase.wantMessage)
			}
		})
	}
}

func TestValidateAccountHistoryRequestTreatsRowKeysAsOpaque(t *testing.T) {
	err := validateAccountHistoryRequest(monitoringsvc.AccountHistoryRequest{
		Accounts: []monitoringsvc.AccountHistoryTarget{
			{RowKey: " row", AuthIndex: "auth-1"},
			{RowKey: "row", AuthIndex: "auth-2"},
		},
	})
	if err != nil {
		t.Fatalf("validate opaque row keys: %v", err)
	}
}

func executeAuthorizedMonitoringRequest(t *testing.T, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	st := newHandlerTestStore(t)
	const adminKey = "cpamp_test_key"
	credential, err := security.NewAdminCredential(adminKey, "test")
	if err != nil {
		t.Fatalf("create admin credential: %v", err)
	}
	if err := st.SaveAdminCredential(context.Background(), credential); err != nil {
		t.Fatalf("save admin credential: %v", err)
	}
	handler := &Handler{App: &app.Context{
		AdminAuthService:  adminauthsvc.New(config.Config{}, st),
		MonitoringService: monitoringsvc.New(st),
	}}
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewBufferString(body))
	req.Header.Set("Authorization", "Bearer "+adminKey)
	recorder := httptest.NewRecorder()
	handler.Handle(recorder, req)
	return recorder
}

func newHandlerTestStore(t testing.TB) *store.Store {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "usage.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() {
		_ = st.Close()
	})
	return st
}

func TestHandleAnalyticsDegradesGracefullyOnModelIdentityMismatch(t *testing.T) {
	ctx := context.Background()
	sqlDB, err := sqliterepo.Open(filepath.Join(t.TempDir(), "usage.sqlite"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	st := store.New(sqlDB)
	t.Cleanup(func() { _ = st.Close() })

	const adminKey = "cpamp_test_key"
	credential, err := security.NewAdminCredential(adminKey, "test")
	if err != nil {
		t.Fatalf("create admin credential: %v", err)
	}
	if err := st.SaveAdminCredential(ctx, credential); err != nil {
		t.Fatalf("save admin credential: %v", err)
	}
	if err := st.SaveModelPrices(ctx, map[string]store.ModelPrice{
		"gpt-5.6-sol": {Prompt: 2, Completion: 8},
	}); err != nil {
		t.Fatalf("save model prices: %v", err)
	}

	fromMS := time.Date(2026, time.July, 2, 1, 0, 0, 0, time.UTC).UnixMilli()
	hour := time.Hour.Milliseconds()
	sumHex := func(label string) string {
		sum := sha256.Sum256([]byte(label))
		return hex.EncodeToString(sum[:])
	}
	events := []usage.Event{
		{
			EventHash:    sumHex("evt-prev"),
			TimestampMS:  fromMS - hour + 1_000,
			Timestamp:    time.UnixMilli(fromMS - hour + 1_000).UTC().Format(time.RFC3339Nano),
			Model:        "gpt-5.6-sol",
			Endpoint:     "POST /v1/chat/completions",
			Method:       "POST",
			Path:         "/v1/chat/completions",
			InputTokens:  100_000,
			OutputTokens: 20,
			TotalTokens:  100_020,
		},
		{
			EventHash:    sumHex("evt-curr"),
			TimestampMS:  fromMS + 1_000,
			Timestamp:    time.UnixMilli(fromMS + 1_000).UTC().Format(time.RFC3339Nano),
			Model:        "gpt-5.6-sol",
			Endpoint:     "POST /v1/chat/completions",
			Method:       "POST",
			Path:         "/v1/chat/completions",
			InputTokens:  120_000,
			OutputTokens: 50,
			TotalTokens:  120_050,
		},
	}
	if _, err := st.InsertEvents(ctx, events); err != nil {
		t.Fatalf("insert events: %v", err)
	}
	catchUpHandlerRollups(t, ctx, st)

	// 1. Comparison-only mismatch -> HTTP 200 with full primary metrics + comparison unavailable.
	if _, err := sqlDB.ExecContext(
		ctx,
		`update usage_hourly_aggregate_v1 set model = 'gpt-5.6-sol-tw', billing_model = 'gpt-5.6-sol-tw' where bucket_ms = ?`,
		fromMS-hour,
	); err != nil {
		t.Fatal(err)
	}

	handler := &Handler{App: &app.Context{
		AdminAuthService:  adminauthsvc.New(config.Config{}, st),
		MonitoringService: monitoringsvc.New(st, true),
	}}
	body := fmt.Sprintf(
		`{"from_ms":%d,"to_ms":%d,"now_ms":%d,"time_zone":"UTC","include":{"summary":true,"summary_comparison":true,"timeline":true,"model_stats":true,"granularity":"hour"}}`,
		fromMS, fromMS+hour, fromMS+hour,
	)
	doAnalytics := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/v0/management/monitoring/analytics", bytes.NewBufferString(body))
		req.Header.Set("Authorization", "Bearer "+adminKey)
		rec := httptest.NewRecorder()
		handler.Handle(rec, req)
		return rec
	}

	rec := doAnalytics()
	if rec.Code != http.StatusOK {
		t.Fatalf("comparison mismatch status = %d body = %s", rec.Code, rec.Body.String())
	}
	var resp monitoringsvc.Response
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if resp.Summary == nil || resp.Summary.TotalCalls != 1 || resp.Summary.TotalCost <= 0 {
		t.Fatalf("unexpected summary on comparison mismatch: %#v", resp.Summary)
	}
	if resp.SummaryComparison != nil {
		t.Fatalf("expected omitted comparison: %#v", resp.SummaryComparison)
	}
	if resp.Coverage == nil || !resp.Coverage.ComparisonPricingUnavailable || resp.Coverage.PricingUnavailable {
		t.Fatalf("unexpected coverage on comparison mismatch: %#v", resp.Coverage)
	}

	// 2. Primary mismatch -> HTTP 200 with non-pricing metrics + pricing_unavailable=true.
	if _, err := sqlDB.ExecContext(
		ctx,
		`update usage_hourly_aggregate_v1 set model = 'gpt-5.6-sol-tw', billing_model = 'gpt-5.6-sol-tw' where bucket_ms = ?`,
		fromMS,
	); err != nil {
		t.Fatal(err)
	}
	rec = doAnalytics()
	if rec.Code != http.StatusOK {
		t.Fatalf("primary mismatch status = %d body = %s", rec.Code, rec.Body.String())
	}
	resp = monitoringsvc.Response{}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal primary degraded response: %v", err)
	}
	if resp.Summary == nil || resp.Summary.TotalCalls != 1 || resp.Summary.TotalTokens != 120_050 || resp.Summary.TotalCost != 0 {
		t.Fatalf("unexpected primary degraded summary: %#v", resp.Summary)
	}
	if resp.Coverage == nil || !resp.Coverage.PricingUnavailable || resp.Coverage.PricingDegradedReason != "model_identity_mismatch" {
		t.Fatalf("unexpected primary degraded coverage: %#v", resp.Coverage)
	}

	// 3. Real recovery DB error -> MUST still return HTTP 500.
	if _, err := sqlDB.ExecContext(ctx, `alter table usage_monitoring_event_projection_v1 rename column normalized_total_input_tokens to unavailable_tokens`); err != nil {
		t.Fatal(err)
	}
	rec = doAnalytics()
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("real recovery DB error must return HTTP 500, got status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHandleAnalyticsPricingRollupQueryErrorReturns500(t *testing.T) {
	ctx := context.Background()
	sqlDB, err := sqliterepo.Open(filepath.Join(t.TempDir(), "usage.sqlite"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	st := store.New(sqlDB)
	t.Cleanup(func() { _ = st.Close() })

	const adminKey = "cpamp_test_key"
	credential, err := security.NewAdminCredential(adminKey, "test")
	if err != nil {
		t.Fatalf("create admin credential: %v", err)
	}
	if err := st.SaveAdminCredential(ctx, credential); err != nil {
		t.Fatalf("save admin credential: %v", err)
	}
	if err := st.SaveModelPrices(ctx, map[string]store.ModelPrice{
		"gpt-5.6-sol": {Prompt: 2, Completion: 8},
	}); err != nil {
		t.Fatalf("save model prices: %v", err)
	}

	fromMS := time.Date(2026, time.July, 2, 1, 0, 0, 0, time.UTC).UnixMilli()
	hour := time.Hour.Milliseconds()
	sumHex := func(label string) string {
		sum := sha256.Sum256([]byte(label))
		return hex.EncodeToString(sum[:])
	}
	events := []usage.Event{
		{
			EventHash:    sumHex("evt-archived"),
			TimestampMS:  fromMS + 1_000,
			Timestamp:    time.UnixMilli(fromMS + 1_000).UTC().Format(time.RFC3339Nano),
			Model:        "gpt-5.6-sol",
			Endpoint:     "POST /v1/chat/completions",
			Method:       "POST",
			Path:         "/v1/chat/completions",
			InputTokens:  100_000,
			OutputTokens: 20,
			TotalTokens:  100_020,
		},
		{
			EventHash:    sumHex("evt-live"),
			TimestampMS:  fromMS + hour + 1_000,
			Timestamp:    time.UnixMilli(fromMS + hour + 1_000).UTC().Format(time.RFC3339Nano),
			Model:        "gpt-5.6-sol",
			Endpoint:     "POST /v1/chat/completions",
			Method:       "POST",
			Path:         "/v1/chat/completions",
			InputTokens:  120_000,
			OutputTokens: 50,
			TotalTokens:  120_050,
		},
	}
	if _, err := st.InsertEvents(ctx, events); err != nil {
		t.Fatalf("insert events: %v", err)
	}
	catchUpHandlerRollups(t, ctx, st)

	// Simulate archived deletion of hour 0 while projection_v1 is clearing,
	// then trigger a real scan error on usage_pricing_hourly_rollups_v1.
	if _, err := sqlDB.ExecContext(ctx, `
		delete from usage_events where timestamp_ms < ?;
		update usage_monitoring_rollup_state set status = 'clearing' where rollup_name = 'projection_v1';
		update usage_pricing_hourly_rollups_v1 set failed = 'corrupt'
	`, fromMS+hour); err != nil {
		t.Fatalf("corrupt pricing rollup state: %v", err)
	}

	handler := &Handler{App: &app.Context{
		AdminAuthService:  adminauthsvc.New(config.Config{}, st),
		MonitoringService: monitoringsvc.New(st, true),
	}}
	body := fmt.Sprintf(
		`{"from_ms":%d,"to_ms":%d,"now_ms":%d,"time_zone":"UTC","include":{"summary":true,"timeline":true,"model_stats":true,"granularity":"hour"}}`,
		fromMS, fromMS+2*hour, fromMS+2*hour,
	)
	req := httptest.NewRequest(http.MethodPost, "/v0/management/monitoring/analytics", bytes.NewBufferString(body))
	req.Header.Set("Authorization", "Bearer "+adminKey)
	rec := httptest.NewRecorder()
	handler.Handle(rec, req)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("pricing rollup query error must return HTTP 500, got status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func catchUpHandlerRollups(t *testing.T, ctx context.Context, st *store.Store) {
	t.Helper()
	now := time.Now().UnixMilli()
	for {
		res, err := st.CatchUpUsageHourlyAggregate(ctx, 100, now)
		if err != nil {
			t.Fatal(err)
		}
		if !res.Pending {
			break
		}
	}
	for {
		res, err := st.CatchUpUsageMonitoringProjection(ctx, 100, now)
		if err != nil {
			t.Fatal(err)
		}
		if !res.Pending {
			break
		}
	}
	for {
		res, err := st.CatchUpUsagePricing(ctx, 100, now)
		if err != nil {
			t.Fatal(err)
		}
		if !res.Pending {
			break
		}
	}
	var _ = (*sql.DB)(nil)
}

func TestWeeklyHistoryPreservesChangesBeyondFirstPage(t *testing.T) {
	t.Chdir(t.TempDir())
	st := newHandlerTestStore(t)
	ctx := context.Background()
	key := "test-history"
	cred, err := security.NewAdminCredential(key, "test")
	if err != nil {
		t.Fatal(err)
	}
	if err = st.SaveAdminCredential(ctx, cred); err != nil {
		t.Fatal(err)
	}
	h := &Handler{App: &app.Context{Store: st, AdminAuthService: adminauthsvc.New(config.Config{}, st)}}
	read := func(token string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/v0/management/monitoring/weekly-history", nil)
		req.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		h.Handle(rec, req)
		return rec
	}
	if read("").Code != http.StatusUnauthorized {
		t.Fatal("history exposed without admin key")
	}
	start := time.Now().UTC().Truncate(time.Hour).Add(-time.Hour)
	minutes := 10080.0
	var events []usage.Event
	for i := 0; i < 30; i++ {
		used := float64(i)
		ts := start.Add(time.Duration(i) * time.Minute)
		events = append(events, usage.Event{
			EventHash: fmt.Sprintf("%064x", i+1), RequestID: fmt.Sprintf("req-%d", i),
			TimestampMS: ts.UnixMilli(), Timestamp: ts.Format(time.RFC3339Nano),
			Model: "gpt-5.6-sol", Provider: "codex", AuthIndex: "test-index",
			AuthFileSnapshot: "test.json", AuthProviderSnapshot: "codex",
			ResponseMetadata: &usage.ResponseHeaderMetadata{Quota: &usage.HeaderQuotaMetadata{
				Primary: &usage.HeaderQuotaWindow{
					UsedPercent: &used, WindowMinutes: &minutes, ResetAtMS: start.Add(48 * time.Hour).UnixMilli(),
				},
			}},
		})
	}
	if _, err = st.InsertEvents(ctx, events); err != nil {
		t.Fatal(err)
	}
	if err = quotasnapshot.New(st).WriteUsageEvents(ctx, events); err != nil {
		t.Fatal(err)
	}
	catchUpHandlerRollups(t, ctx, st)
	rec := read(key)
	var series []store.WeeklySeries
	if err = json.Unmarshal(rec.Body.Bytes(), &series); err != nil || len(series) != 1 || len(series[0].Points) != 30 || series[0].Points[0].Remaining != 100 || series[0].Points[29].Remaining != 71 {
		t.Fatalf("history %d %s", rec.Code, rec.Body.String())
	}
	raw := fmt.Sprintf(`[{"timestamp_ms":%d,"remaining_percent":93,"reset_ms":%d,"private":"never-forward"}]`, start.UnixMilli(), start.Add(7*24*time.Hour).UnixMilli())
	if err := os.WriteFile("kid-weekly.json", []byte(raw), 0600); err != nil {
		t.Fatal(err)
	}
	rec = read(key)
	if err := json.Unmarshal(rec.Body.Bytes(), &series); err != nil || len(series) != 2 || series[1].AuthIndex != "relay:kid" || len(series[1].Points) != 1 || series[1].Points[0].Remaining != 93 || strings.Contains(rec.Body.String(), "never-forward") {
		t.Fatalf("invalid relay series: %s", rec.Body.String())
	}
}
