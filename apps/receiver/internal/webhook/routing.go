package webhook

// The routing table defaults and ingress lookup (BOOP-562, #1072).
//
// DefaultRoutingRules derives the platform's default routing_rules
// rows directly from webhookEventTypes (the receiver's canonical
// event switch vocabulary in events.go). A bidirectional drift test
// (routing_test.go) proves that dispatchWebhookEvent, webhookEventTypes,
// DefaultRoutingRules, and the v73 migration seed all agree.
//
// Ingress calls resolveRoutingProfile before constructing a
// ReviewIntent or enqueueing a workflow. A disabled rule refuses
// dispatch cleanly; an enabled rule naming a profile missing from the
// profiles table fails closed with store.ErrUnknownProfile.

import (
	"context"
	"errors"

	"github.com/michaelruelas/boop-receiver/internal/store"
)

// routingSpec is the default runner-profile mapping for one event
// type in webhookEventTypes.
type routingSpec struct {
	ProfileName string
	Enabled     bool
}

// defaultEventRouting maps every event type in webhookEventTypes to
// its default runner profile and enabled flag.
//
// App-management events (installation, installation_repositories) are
// handled directly inside the receiver rather than dispatched to a
// runner Job, so their routing rules are disabled with an empty
// profile name. The issues event routes to the triage profile with
// enabled = true (BOOP-571, #1081). The push event routes to the
// learning profile enabled (BOOP-575, #1085); the push handler
// itself applies the base-branch filter before dispatching.
var defaultEventRouting = map[string]routingSpec{
	eventPullRequest:              {ProfileName: store.ProfileReview, Enabled: true},
	eventIssueComment:             {ProfileName: store.ProfileReview, Enabled: true},
	eventIssues:                   {ProfileName: store.ProfileTriage, Enabled: true},
	eventInstallation:             {ProfileName: "", Enabled: false},
	eventInstallationRepositories: {ProfileName: "", Enabled: false},
	eventPush:                     {ProfileName: store.ProfileLearning, Enabled: true},
}

// DefaultRoutingRules generates the default platform routing_rules
// rows from the receiver's canonical webhookEventTypes vocabulary.
func DefaultRoutingRules() []store.RoutingRule {
	rules := make([]store.RoutingRule, 0, len(webhookEventTypes))
	for _, ev := range webhookEventTypes {
		spec := defaultEventRouting[ev]
		rules = append(rules, store.RoutingRule{
			TenantID:    "",
			EventType:   ev,
			ProfileName: spec.ProfileName,
			Enabled:     spec.Enabled,
		})
	}
	return rules
}

// resolveRoutingProfile looks up the effective routing rule for
// (tenantID, eventType) before ingress enqueues a workflow or submits
// a Job.
//
// Return semantics:
//   - (profileName, true, nil): rule is enabled and profileName is
//     verified to exist in profiles.
//   - ("", false, nil): rule exists and is disabled — caller must
//     refuse to enqueue or submit.
//   - ("", false, err): lookup failed closed (e.g.
//     store.ErrUnknownProfile if an enabled row names a missing
//     profile, store.ErrUnknownRoutingRule if no rule exists, or a
//     store outage).
func (h *Handler) resolveRoutingProfile(ctx context.Context, tenantID, eventType string) (string, bool, error) {
	if h.store == nil {
		spec, ok := defaultEventRouting[eventType]
		if !ok {
			return "", false, store.ErrUnknownRoutingRule
		}
		if !spec.Enabled {
			return "", false, nil
		}
		return spec.ProfileName, true, nil
	}
	rule, err := h.store.ResolveRoutingRule(ctx, tenantID, eventType)
	if err != nil {
		// Fall back to defaultEventRouting when a newly-added default
		// rule has not been seeded into routing_rules yet (e.g. a test
		// database migrated without calling SeedRoutingRules). Unknown
		// events still return ErrUnknownRoutingRule, and store outages
		// still fail closed.
		if errors.Is(err, store.ErrUnknownRoutingRule) {
			if spec, ok := defaultEventRouting[eventType]; ok {
				if !spec.Enabled {
					return "", false, nil
				}
				if _, perr := h.store.GetProfile(ctx, spec.ProfileName); perr != nil {
					return "", false, perr
				}
				return spec.ProfileName, true, nil
			}
		}
		return "", false, err
	}
	if !rule.Enabled {
		return "", false, nil
	}
	return rule.ProfileName, true, nil
}
