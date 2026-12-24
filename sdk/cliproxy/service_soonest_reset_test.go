package cliproxy

import (
	"testing"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/config"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
)

func TestSoonestResetFirstConfigWiring(t *testing.T) {
	for _, alias := range []string{"soonest-reset-first", "soonestresetfirst", "srf", "  SRF  "} {
		got, ok := config.NormalizeRoutingStrategy(alias)
		if !ok || got != "soonest-reset-first" {
			t.Fatalf("NormalizeRoutingStrategy(%q) = (%q, %v), want (soonest-reset-first, true)", alias, got, ok)
		}
	}

	bare := newRoutingSelector(routingRuntimeState{
		strategy:        "soonest-reset-first",
		sessionAffinity: false,
	})
	if _, ok := bare.(*coreauth.SoonestResetSelector); !ok {
		t.Fatalf("bare selector type = %T, want *auth.SoonestResetSelector", bare)
	}

	wrapped := newRoutingSelector(routingRuntimeState{
		strategy:        "soonest-reset-first",
		sessionAffinity: true,
	})
	if _, ok := wrapped.(*coreauth.SessionAffinitySelector); !ok {
		t.Fatalf("affinity selector type = %T, want *auth.SessionAffinitySelector", wrapped)
	}
}
