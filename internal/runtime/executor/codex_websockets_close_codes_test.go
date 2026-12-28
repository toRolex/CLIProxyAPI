package executor

import (
	"errors"
	"net/http"
	"testing"

	"github.com/gorilla/websocket"
	cliproxyexecutor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
)

func TestCodexWebsocketTurnTransportError_RecoverableCloseCodes(t *testing.T) {
	recoverable := []int{
		websocket.CloseGoingAway,
		websocket.CloseAbnormalClosure,
		websocket.CloseServiceRestart,
		websocket.CloseTryAgainLater,
		1014,
	}
	for _, code := range recoverable {
		err := &websocket.CloseError{Code: code, Text: "transient close"}
		got := codexWebsocketTurnTransportError(err)
		if !cliproxyexecutor.IsUpstreamWebsocketTurnError(got) {
			t.Fatalf("close code %d: expected UpstreamWebsocketTurnError, got %T (%v)", code, got, got)
		}
	}

	nonRecoverable := []error{
		&websocket.CloseError{Code: websocket.CloseNormalClosure, Text: "normal"},
		&websocket.CloseError{Code: websocket.ClosePolicyViolation, Text: "policy"},
		&websocket.CloseError{Code: websocket.CloseMessageTooBig, Text: "too big"},
		statusErr{code: http.StatusTooManyRequests, msg: "rate limited"},
	}
	for _, err := range nonRecoverable {
		got := codexWebsocketTurnTransportError(err)
		if cliproxyexecutor.IsUpstreamWebsocketTurnError(got) {
			t.Fatalf("err %v: expected unchanged error, got UpstreamWebsocketTurnError", err)
		}
		if !errors.Is(got, err) {
			t.Fatalf("err %v: expected original error preserved, got %v", err, got)
		}
	}
}
