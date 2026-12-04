package store

// The packet set (BOOP-1370): the concern bundles a tenant's tier
// may dispatch, and the packet ceiling that bounds how many packets
// one review dispatches.
//
// A packet is one contract (or behavior) reviewed under one concern
// bundle: the bundle's skills answer the bundle's one question kind
// over the packet's scope. The tier ladder counts packets, not
// skills — solo 3, power_solo 5, team 8, enterprise 12 — so the
// receiver resolves the packet set (the bundles the tier may use)
// and the tier's packet ceiling beside it.
//
// The set is the tier's menu, not the review's packet count. The
// ceiling bounds the packets one review dispatches, and only the
// runner knows how many packets a change needs (one per bundle the
// plan uses). The plan reads the ceiling, the set, and the
// always-on bundles, and says so when a change needs more packets
// than the tier buys.
//
// The Job carries the packet set in #1378; until then the Job
// carries the resolved skill set and the same number as its quota.

import (
	"context"
	"fmt"
)

// PacketBundle is one concern bundle as the packet set carries it:
// what it answers, the contract kinds it applies to, whether it is
// always-on, and the skills it may dispatch. The runnable subset is
// `eligible_skills`, not `skills`: ConcernBundle.Skills is the
// bundle's full catalog membership, and a consumer holding one type
// or the other must be able to tell the two apart by the key.
type PacketBundle struct {
	Name           string   `json:"name"`
	QuestionKind   string   `json:"question_kind"`
	Description    string   `json:"description"`
	ContractKinds  []string `json:"contract_kinds"`
	AlwaysOn       bool     `json:"always_on"`
	EligibleSkills []string `json:"eligible_skills"`
}

// PacketSet is the resolved packet menu for one tenant's tier.
type PacketSet struct {
	TenantID string `json:"tenant_id"`
	Plan     string `json:"plan"`
	// Quota is the tier's ladder number: how many packets one
	// review may dispatch. It is the same column ResolvedSkills
	// carries as Quota, and it keeps that name on the wire: two
	// names for one number is how the two readers start to
	// disagree.
	Quota int `json:"quota"`
	// Bundles are the concern bundles the tier may dispatch, ordered
	// by name. Their number is not bounded by the ceiling — the
	// ceiling bounds the packets a review draws from them.
	Bundles []PacketBundle `json:"bundles"`
	// AlwaysOn names the bundles in the set the catalog marks
	// mandatory. An always-on bundle applies to every contract of
	// the kinds it covers, so a review that touches those contracts
	// spends a packet slot on it whatever the plan assigned.
	AlwaysOn []string `json:"always_on"`
}

// ResolvePacketSet resolves the packet set for a tenant's tier.
//
// Eligibility comes from resolveEligibleSkills — the same gate
// ResolveSkills projects (enabled, tier_min, the tenant's
// allow-list) and the same ceiling, read once. The packet set reads
// the gate, never the skills menu, so the two resolvers stay
// independent and the ceiling cannot disagree with the number the
// Job env carries.
//
// The bundles come from ResolveConcernBundles, so a row the runner's
// catalog no longer has never resolves and a disabled bundle never
// resolves: a stale row cannot reach a Job.
//
// A bundle the tenant's tier may not run drops out: a bundle whose
// skills are all disabled, above the tier, or outside the tenant's
// allow-list has nothing to dispatch. A bundle with some runnable
// skills keeps those skills and drops the rest.
//
// The ceiling is the tier's ladder number (BOOP-1370). It is the
// per-review packet budget, not a cap on the set: the plan picks the
// packets out of the set and stops at the ceiling.
func (s *Store) ResolvePacketSet(ctx context.Context, tenantID string) (PacketSet, error) {
	// The eligible skills are the bundle membership's gate: a
	// bundle the tenant may not run any of is not in the set.
	eligible, err := s.resolveEligibleSkills(ctx, tenantID)
	if err != nil {
		return PacketSet{}, fmt.Errorf("store: resolve packet set: %w", err)
	}
	runnable := eligible.names()
	bundles, err := s.ResolveConcernBundles(ctx)
	if err != nil {
		return PacketSet{}, fmt.Errorf("store: resolve packet set: %w", err)
	}

	out := make([]PacketBundle, 0, len(bundles))
	alwaysOn := []string{}
	for _, b := range bundles {
		skills := []string{}
		for _, name := range b.Skills {
			if runnable[name] {
				skills = append(skills, name)
			}
		}
		if len(skills) == 0 {
			continue
		}
		out = append(out, PacketBundle{
			Name:           b.Name,
			QuestionKind:   b.QuestionKind,
			Description:    b.Description,
			ContractKinds:  b.ContractKinds,
			AlwaysOn:       b.AlwaysOn,
			EligibleSkills: skills,
		})
		if b.AlwaysOn {
			alwaysOn = append(alwaysOn, b.Name)
		}
	}
	return PacketSet{
		TenantID: eligible.tenantID,
		Plan:     string(eligible.plan),
		Quota:    eligible.quota,
		Bundles:  out,
		AlwaysOn: alwaysOn,
	}, nil
}
