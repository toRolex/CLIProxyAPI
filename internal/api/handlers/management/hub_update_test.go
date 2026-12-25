package management

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/buildinfo"
)

func TestHubUpdateStatusAndWhitelistedApply(t *testing.T) {
	gin.SetMode(gin.TestMode)

	ghStub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[
			{"tag_name":"panel-v1.14.13-rolex.1","html_url":"https://example.invalid/panel","draft":false,"prerelease":false},
			{"tag_name":"v8.1.38-rolex.1","html_url":"https://example.invalid/cpa","draft":false,"prerelease":false}
		]`))
	}))
	defer ghStub.Close()

	dir := t.TempDir()
	stateFile := filepath.Join(dir, "job.json")
	panelVerFile := filepath.Join(dir, "version.txt")
	markerFile := filepath.Join(dir, "ran.txt")
	scriptFile := filepath.Join(dir, "upgrade.sh")

	if err := os.WriteFile(panelVerFile, []byte("panel-v1.14.12-rolex.1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	scriptBody := "#!/bin/sh\necho \"$1\" > " + markerFile + "\n"
	if err := os.WriteFile(scriptFile, []byte(scriptBody), 0o700); err != nil {
		t.Fatal(err)
	}

	origVer := buildinfo.Version
	buildinfo.Version = "8.1.37-rolex.1"
	t.Cleanup(func() { buildinfo.Version = origVer })

	t.Setenv("CPA_GITHUB_API_BASE", ghStub.URL)
	t.Setenv("CPA_RELEASE_REPO", "toRolex/CLIProxyAPI")
	t.Setenv("CPA_HUB_UPGRADE_STATE_FILE", stateFile)
	t.Setenv("CPA_HUB_PANEL_VERSION_FILE", panelVerFile)
	t.Setenv("CPA_HUB_UPGRADE_SCRIPT", scriptFile)
	t.Setenv("CPA_HUB_UPGRADE_DIRECT", "1")
	t.Setenv("CPA_HUB_UPGRADE_ALLOW", "0")

	h := &Handler{}
	r := gin.New()
	r.GET("/status", h.GetHubUpdateStatus)
	r.POST("/apply", h.PostHubUpdateApply)

	// 1. Status reflects both CPA and panel updates, disabled when ALLOW=0
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/status?refresh=1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /status = %d, want 200", rec.Code)
	}
	var st hubUpdateStatusResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if st.Enabled {
		t.Fatalf("expected Enabled=false when ALLOW=0")
	}
	if !st.CPA.UpdateAvailable || st.CPA.Latest != "v8.1.38-rolex.1" {
		t.Fatalf("unexpected CPA status: %+v", st.CPA)
	}
	if !st.Panel.UpdateAvailable || st.Panel.Latest != "panel-v1.14.13-rolex.1" {
		t.Fatalf("unexpected Panel status: %+v", st.Panel)
	}

	// 2. Apply blocked when ALLOW=0
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/apply", bytes.NewBufferString(`{"target":"cpa"}`)))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("POST /apply (disabled) = %d, want 403", rec.Code)
	}

	// 3. Enable ALLOW=1, reject invalid target
	t.Setenv("CPA_HUB_UPGRADE_ALLOW", "1")
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/apply", bytes.NewBufferString(`{"target":"cpa; rm -rf /"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("POST /apply (invalid target) = %d, want 400", rec.Code)
	}

	// 4. Valid target launches fixed script with whitelisted arg
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/apply", bytes.NewBufferString(`{"target":"panel"}`)))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("POST /apply (panel) = %d, want 202: %s", rec.Code, rec.Body.String())
	}
	gotMarker, err := os.ReadFile(markerFile)
	if err != nil || string(bytes.TrimSpace(gotMarker)) != "panel" {
		t.Fatalf("marker = %q (err=%v), want panel", string(gotMarker), err)
	}
}
