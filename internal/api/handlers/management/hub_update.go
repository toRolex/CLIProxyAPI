package management

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/buildinfo"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/util"
	sdkconfig "github.com/router-for-me/CLIProxyAPI/v8/sdk/config"
)

const (
	defaultHubReleaseRepo = "toRolex/CLIProxyAPI"
	hubReleaseCacheTTL    = 60 * time.Second
)

type hubReleaseEntry struct {
	TagName    string `json:"tag_name"`
	HTMLURL    string `json:"html_url"`
	Draft      bool   `json:"draft"`
	Prerelease bool   `json:"prerelease"`
}

type hubComponentUpdate struct {
	Installed       string `json:"installed"`
	Latest          string `json:"latest"`
	UpdateAvailable bool   `json:"update_available"`
	ReleaseURL      string `json:"release_url,omitempty"`
}

type hubUpgradeJobState struct {
	State      string `json:"state"`
	Target     string `json:"target,omitempty"`
	StartedAt  string `json:"started_at,omitempty"`
	FinishedAt string `json:"finished_at,omitempty"`
	Message    string `json:"message,omitempty"`
}

type hubUpdateStatusResponse struct {
	Enabled   bool               `json:"enabled"`
	Repo      string             `json:"repo"`
	CheckedAt string             `json:"checked_at"`
	CPA       hubComponentUpdate `json:"cpa"`
	Panel     hubComponentUpdate `json:"panel"`
	Job       hubUpgradeJobState `json:"job"`
	Error     string             `json:"error,omitempty"`
}

type hubReleaseCache struct {
	mu        sync.Mutex
	repo      string
	fetchedAt time.Time
	cpaTag    string
	cpaURL    string
	panelTag  string
	panelURL  string
}

var globalHubReleaseCache hubReleaseCache

func hubReleaseRepo() string {
	if v := strings.TrimSpace(os.Getenv("CPA_RELEASE_REPO")); v != "" {
		return v
	}
	return defaultHubReleaseRepo
}

func hubUpgradeAllowed() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("CPA_HUB_UPGRADE_ALLOW")))
	return v == "1" || v == "true" || v == "yes"
}

func hubUpgradeScriptPath() string {
	return strings.TrimSpace(os.Getenv("CPA_HUB_UPGRADE_SCRIPT"))
}

func hubUpgradeStateFile() string {
	if v := strings.TrimSpace(os.Getenv("CPA_HUB_UPGRADE_STATE_FILE")); v != "" {
		return v
	}
	return "/home/data2/luolie/cache/cpa-hub-upgrade-job.json"
}

func hubPanelVersionFile() string {
	if v := strings.TrimSpace(os.Getenv("CPA_HUB_PANEL_VERSION_FILE")); v != "" {
		return v
	}
	return "/home/data2/luolie/agent/cpa-manager-plus/panel/version.txt"
}

func normalizeVersionTag(raw string) string {
	v := strings.TrimSpace(raw)
	if v == "" || strings.EqualFold(v, "dev") || strings.EqualFold(v, "unknown") {
		return v
	}
	if strings.HasPrefix(v, "panel-v") || strings.HasPrefix(v, "v") {
		return v
	}
	if strings.HasPrefix(v, "panel-") {
		return "panel-v" + strings.TrimPrefix(v, "panel-")
	}
	return "v" + v
}

func readInstalledPanelVersion() string {
	data, err := os.ReadFile(hubPanelVersionFile())
	if err != nil {
		return ""
	}
	return normalizeVersionTag(string(data))
}

func readHubUpgradeJobState() hubUpgradeJobState {
	data, err := os.ReadFile(hubUpgradeStateFile())
	if err != nil {
		return hubUpgradeJobState{State: "idle"}
	}
	var st hubUpgradeJobState
	if err := json.Unmarshal(data, &st); err != nil || strings.TrimSpace(st.State) == "" {
		return hubUpgradeJobState{State: "idle"}
	}
	return st
}

func writeHubUpgradeJobState(st hubUpgradeJobState) error {
	path := hubUpgradeStateFile()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	payload, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(payload, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (h *Handler) fetchLatestHubReleases(ctx context.Context, repo string, forceRefresh bool) (cpaTag, cpaURL, panelTag, panelURL string, err error) {
	if !forceRefresh {
		globalHubReleaseCache.mu.Lock()
		fresh := globalHubReleaseCache.repo == repo &&
			!globalHubReleaseCache.fetchedAt.IsZero() &&
			time.Since(globalHubReleaseCache.fetchedAt) < hubReleaseCacheTTL
		if fresh {
			cpaTag = globalHubReleaseCache.cpaTag
			cpaURL = globalHubReleaseCache.cpaURL
			panelTag = globalHubReleaseCache.panelTag
			panelURL = globalHubReleaseCache.panelURL
			globalHubReleaseCache.mu.Unlock()
			return cpaTag, cpaURL, panelTag, panelURL, nil
		}
		globalHubReleaseCache.mu.Unlock()
	}

	apiBase := strings.TrimRight(strings.TrimSpace(os.Getenv("CPA_GITHUB_API_BASE")), "/")
	if apiBase == "" {
		apiBase = "https://api.github.com"
	}
	endpoint := fmt.Sprintf("%s/repos/%s/releases?per_page=20", apiBase, repo)

	client := &http.Client{Timeout: 12 * time.Second}
	if h != nil && h.cfg != nil && strings.TrimSpace(h.cfg.ProxyURL) != "" {
		util.SetProxy(&sdkconfig.SDKConfig{ProxyURL: strings.TrimSpace(h.cfg.ProxyURL)}, client)
	}
	req, errReq := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if errReq != nil {
		return "", "", "", "", errReq
	}
	setLatestReleaseRequestHeaders(req)

	resp, errDo := client.Do(req)
	if errDo != nil {
		return "", "", "", "", errDo
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return "", "", "", "", fmt.Errorf("github releases status %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var entries []hubReleaseEntry
	if errDec := json.NewDecoder(resp.Body).Decode(&entries); errDec != nil {
		return "", "", "", "", errDec
	}

	for _, rel := range entries {
		if rel.Draft || rel.Prerelease {
			continue
		}
		tag := strings.TrimSpace(rel.TagName)
		if panelTag == "" && strings.HasPrefix(tag, "panel-v") {
			panelTag = tag
			panelURL = strings.TrimSpace(rel.HTMLURL)
			continue
		}
		if cpaTag == "" && strings.HasPrefix(tag, "v") && !strings.HasPrefix(tag, "panel-") {
			cpaTag = tag
			cpaURL = strings.TrimSpace(rel.HTMLURL)
		}
	}

	globalHubReleaseCache.mu.Lock()
	globalHubReleaseCache.repo = repo
	globalHubReleaseCache.fetchedAt = time.Now()
	globalHubReleaseCache.cpaTag = cpaTag
	globalHubReleaseCache.cpaURL = cpaURL
	globalHubReleaseCache.panelTag = panelTag
	globalHubReleaseCache.panelURL = panelURL
	globalHubReleaseCache.mu.Unlock()

	return cpaTag, cpaURL, panelTag, panelURL, nil
}

// GetHubUpdateStatus reports installed vs latest fork releases for both CPA and
// the custom CPAMP panel along with any in-flight upgrade job status.
func (h *Handler) GetHubUpdateStatus(c *gin.Context) {
	repo := hubReleaseRepo()
	forceRefresh := c.Query("refresh") == "1" || strings.EqualFold(c.Query("refresh"), "true")

	cpaInstalled := normalizeVersionTag(buildinfo.Version)
	panelInstalled := readInstalledPanelVersion()
	job := readHubUpgradeJobState()

	cpaLatest, cpaURL, panelLatest, panelURL, errFetch := h.fetchLatestHubReleases(c.Request.Context(), repo, forceRefresh)

	resp := hubUpdateStatusResponse{
		Enabled:   hubUpgradeAllowed() && hubUpgradeScriptPath() != "",
		Repo:      repo,
		CheckedAt: time.Now().UTC().Format(time.RFC3339),
		CPA: hubComponentUpdate{
			Installed:       cpaInstalled,
			Latest:          cpaLatest,
			UpdateAvailable: cpaLatest != "" && cpaInstalled != "" && cpaInstalled != "dev" && cpaLatest != cpaInstalled,
			ReleaseURL:      cpaURL,
		},
		Panel: hubComponentUpdate{
			Installed:       panelInstalled,
			Latest:          panelLatest,
			UpdateAvailable: panelLatest != "" && panelInstalled != "" && panelLatest != panelInstalled,
			ReleaseURL:      panelURL,
		},
		Job: job,
	}
	if errFetch != nil {
		resp.Error = errFetch.Error()
	}
	c.JSON(http.StatusOK, resp)
}

// PostHubUpdateApply triggers the fixed host-side upgrade script for a strictly
// whitelisted target ("cpa", "panel", or "all") in an isolated transient systemd
// user unit so restarting cliproxyapi.service does not terminate the upgrade.
func (h *Handler) PostHubUpdateApply(c *gin.Context) {
	if !hubUpgradeAllowed() {
		c.JSON(http.StatusForbidden, gin.H{"error": "hub_upgrade_disabled", "message": "set CPA_HUB_UPGRADE_ALLOW=1 to enable"})
		return
	}
	script := hubUpgradeScriptPath()
	if script == "" || !filepath.IsAbs(script) {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "hub_upgrade_unconfigured", "message": "CPA_HUB_UPGRADE_SCRIPT must be an absolute path"})
		return
	}
	info, errStat := os.Stat(script)
	if errStat != nil || info.IsDir() {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "hub_upgrade_script_missing", "message": "configured upgrade script is unavailable"})
		return
	}

	var body struct {
		Target string `json:"target"`
	}
	if errBind := c.ShouldBindJSON(&body); errBind != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_body"})
		return
	}
	target := strings.ToLower(strings.TrimSpace(body.Target))
	switch target {
	case "cpa", "panel", "all":
	default:
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_target", "message": "target must be cpa, panel, or all"})
		return
	}

	prev := readHubUpgradeJobState()
	if prev.State == "running" {
		if ts, errParse := time.Parse(time.RFC3339, prev.StartedAt); errParse == nil && time.Since(ts) < 10*time.Minute {
			c.JSON(http.StatusConflict, gin.H{"error": "upgrade_in_progress", "job": prev})
			return
		}
	}

	nowStr := time.Now().UTC().Format(time.RFC3339)
	job := hubUpgradeJobState{
		State:     "running",
		Target:    target,
		StartedAt: nowStr,
		Message:   fmt.Sprintf("starting %s upgrade", target),
	}
	if errWrite := writeHubUpgradeJobState(job); errWrite != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "state_write_failed", "message": errWrite.Error()})
		return
	}

	var cmd *exec.Cmd
	if strings.TrimSpace(os.Getenv("CPA_HUB_UPGRADE_DIRECT")) == "1" {
		cmd = exec.Command(script, target)
	} else {
		unit := fmt.Sprintf("cpa-hub-upgrade-%d", time.Now().Unix())
		cmd = exec.Command("systemd-run", "--user", "--no-block", "--collect", "--unit="+unit, script, target)
	}
	if out, errStart := cmd.CombinedOutput(); errStart != nil {
		job.State = "failed"
		job.FinishedAt = time.Now().UTC().Format(time.RFC3339)
		job.Message = fmt.Sprintf("failed to launch upgrade: %v (%s)", errStart, strings.TrimSpace(string(out)))
		_ = writeHubUpgradeJobState(job)
		c.JSON(http.StatusInternalServerError, gin.H{"error": "upgrade_launch_failed", "job": job})
		return
	}

	c.JSON(http.StatusAccepted, gin.H{"ok": true, "job": job})
}
