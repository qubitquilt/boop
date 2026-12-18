package webhook

// BOOP-551: the isolated working tree.
//
// Two contracts are under test here:
//
//   - the isolated mode's Job carries a private work volume and the
//     env vars that point the runner at it, and the tenant PVC keeps
//     a git cache rather than a working tree;
//   - the mode's vocabulary: an unknown value falls back to the shared
//     mode, and the receiver knows which values are known.
//
// The mode's own composition — the two intent-resolution surfaces
// and the fields the Job builder consumes — is in
// boop551_composition_test.go, beside this one.
//
// The tenant's concurrency budget and the tenant-scoped drain are
// separate contracts, in the follow-up PR (#1452). The boot warning
// that names a rejected mode lives where the boot happens:
// cmd/receiver.

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
)

// The isolated Job's private work volume: one emptyDir per review,
// mounted beside the tenant PVC rather than inside it.
func TestBOOP551_TheIsolatedJobCarriesAPrivateWorkVolume(t *testing.T) {
	v := templateVars{
		Owner:          "qubitquilt",
		Repo:           "boop",
		Number:         "1",
		SHA:            "0123456789abcdef",
		SHA7:           "0123456",
		BaseRef:        "main",
		InstallationID: "1",
		ReviewNumber:   "1",
		Image:          "img",
		JobTokenSecret: "test-job-token-secret",
		PVCName:        "boop-qubitquilt-qubitquilt-boop",
		PVCSubPath:     "qubitquilt/qubitquilt-boop",
		Isolated:       true,
		StorageQuotaGB: 30,
	}
	job, err := buildJob(v, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}

	var found bool
	for _, vol := range job.Spec.Template.Spec.Volumes {
		if vol.Name != isolatedWorkVolumeName {
			continue
		}
		found = true
		if vol.EmptyDir == nil {
			t.Fatalf("the private work volume is not an emptyDir: %+v", vol.VolumeSource)
		}
		if vol.EmptyDir.SizeLimit == nil {
			t.Errorf("the private work volume has no size limit")
		} else if got := vol.EmptyDir.SizeLimit.Value(); got != 30*1024*1024*1024 {
			t.Errorf("the private work volume's size limit = %d, want the tenant's 30 GiB", got)
		}
	}
	if !found {
		t.Fatalf("the Job has no %s volume: %+v", isolatedWorkVolumeName, job.Spec.Template.Spec.Volumes)
	}

	var mounted bool
	for _, m := range job.Spec.Template.Spec.Containers[0].VolumeMounts {
		if m.Name == isolatedWorkVolumeName {
			mounted = true
			if m.MountPath != isolatedRepoMountPath {
				t.Errorf("the private work volume is mounted at %q, want %q", m.MountPath, isolatedRepoMountPath)
			}
		}
	}
	if !mounted {
		t.Errorf("the Job does not mount the private work volume")
	}

	// The runner's three paths: the private checkout, the shared
	// cache it borrows from, and its own structural index.
	if got := jobEnv(t, job, "BOOP_REPO_DIR"); got != isolatedRepoMountPath+"/repo" {
		t.Errorf("BOOP_REPO_DIR = %q, want %q", got, isolatedRepoMountPath+"/repo")
	}
	if got := jobEnv(t, job, "BOOP_TENANT_CACHE_DIR"); got != workMountPath+"/repo" {
		t.Errorf("BOOP_TENANT_CACHE_DIR = %q, want %q", got, workMountPath+"/repo")
	}
	if got := jobEnv(t, job, "BOOP_TOKENADE_DIR"); got != isolatedRepoMountPath+"/.tokenade" {
		t.Errorf("BOOP_TOKENADE_DIR = %q, want %q", got, isolatedRepoMountPath+"/.tokenade")
	}
}

// The isolated mode's two path env vars are stamped here as Go
// literals and read by the runner as TypeScript. Each side's test
// holding its own copy means a one-sided rename leaves every suite
// green while isolated reviews lose the cache borrow and share the
// image-pinned index directory.
//
// The contract is one file, read by both suites - the same pattern
// the OpenRouter key uses (boop443-openrouter-env-contract.json).
// This test requires a full checkout containing both receiver and
// runner.
func TestBOOP551_TheIsolatedEnvContractIsSharedWithTheRunner(t *testing.T) {
	data, err := os.ReadFile("../../../runner/src/lib/testdata/boop551-isolated-env-contract.json")
	if err != nil {
		t.Fatalf("read the isolated env contract fixture: %v", err)
	}
	var contract struct {
		CacheDirEnvName    string `json:"cacheDirEnvName"`
		TokenadeDirEnvName string `json:"tokenadeDirEnvName"`
	}
	if err := json.Unmarshal(data, &contract); err != nil {
		t.Fatalf("parse the isolated env contract fixture: %v", err)
	}
	if contract.CacheDirEnvName == "" || contract.TokenadeDirEnvName == "" {
		t.Fatal("the isolated env contract must name both env vars")
	}

	v := templateVars{
		Owner:          "qubitquilt",
		Repo:           "boop",
		Number:         "1",
		SHA:            "0123456789abcdef",
		SHA7:           "0123456",
		BaseRef:        "main",
		InstallationID: "1",
		ReviewNumber:   "1",
		Image:          "img",
		JobTokenSecret: "test-job-token-secret",
		PVCName:        "boop-qubitquilt-qubitquilt-boop",
		PVCSubPath:     "qubitquilt/qubitquilt-boop",
		Isolated:       true,
		StorageQuotaGB: 30,
	}
	job, err := buildJob(v, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	if got := jobEnv(t, job, contract.CacheDirEnvName); got != workMountPath+"/repo" {
		t.Errorf("%s = %q, want %q", contract.CacheDirEnvName, got, workMountPath+"/repo")
	}
	if got := jobEnv(t, job, contract.TokenadeDirEnvName); got != isolatedRepoMountPath+"/.tokenade" {
		t.Errorf("%s = %q, want %q", contract.TokenadeDirEnvName, got, isolatedRepoMountPath+"/.tokenade")
	}
}

// The shared mode keeps the Job spec it had: no private volume and
// no path overrides.
func TestBOOP551_TheSharedJobHasNoPrivateVolume(t *testing.T) {
	v := templateVars{
		Owner:          "qubitquilt",
		Repo:           "boop",
		Number:         "1",
		SHA:            "0123456789abcdef",
		SHA7:           "0123456",
		BaseRef:        "main",
		InstallationID: "1",
		ReviewNumber:   "1",
		Image:          "img",
		JobTokenSecret: "test-job-token-secret",
		PVCName:        "boop-qubitquilt-qubitquilt-boop",
		PVCSubPath:     "qubitquilt/qubitquilt-boop",
	}
	job, err := buildJob(v, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	for _, vol := range job.Spec.Template.Spec.Volumes {
		if vol.Name == isolatedWorkVolumeName {
			t.Errorf("the shared mode carries the private work volume")
		}
	}
	for _, name := range []string{"BOOP_REPO_DIR", "BOOP_TENANT_CACHE_DIR", "BOOP_TOKENADE_DIR"} {
		for _, env := range job.Spec.Template.Spec.Containers[0].Env {
			if env.Name == name && env.Value != "" {
				t.Errorf("the shared mode sets %s = %q", name, env.Value)
			}
		}
	}
}

// The vocabulary: which mode values the receiver knows.
//
// This is the vocabulary the boot warning is built from. The
// warning itself is tested where the boot happens, in
// cmd/receiver - a test in this package could not reach the log, and
// a name that promised the operator would SEE the rejection would
// have been a name this body does not keep.
func TestBOOP551_TheKnownModeVocabulary(t *testing.T) {
	if KnownRepoMode("isolatedd") {
		t.Errorf("a typo'd mode was accepted as known")
	}
	// The list is handed out as a copy on purpose: an exported
	// mutable slice would let a caller change what the receiver
	// accepts. The copy has to be a copy.
	names := RepoModeNames()
	if len(names) == 0 {
		t.Fatalf("the receiver knows no mode")
	}
	names[0] = "tampered"
	for _, mode := range RepoModeNames() {
		if mode == "tampered" {
			t.Fatalf("a caller changed the vocabulary the receiver accepts")
		}
	}
	if !KnownRepoMode("") {
		t.Errorf("the empty value names the default mode and must be known")
	}
	for _, known := range []string{RepoModeShared, RepoModeIsolated} {
		if !KnownRepoMode(known) {
			t.Errorf("the mode %q was not recognised as known", known)
		}
	}
	if got := ParseRepoMode("isolatedd"); got != RepoModeShared {
		t.Errorf("a typo'd mode resolved to %q, want the shared mode", got)
	}
}

// A mode the receiver knows parses to itself, and a value it does
// not know falls back to the default.
func TestBOOP551_AModeParsesToItselfOrFallsBackToTheDefault(t *testing.T) {
	for _, mode := range RepoModeNames() {
		if got := ParseRepoMode(mode); got != mode {
			t.Errorf("ParseRepoMode(%q) = %q, want the mode itself", mode, got)
		}
	}
	if got := ParseRepoMode(""); got != RepoModeDefault {
		t.Errorf("ParseRepoMode(\"\") = %q, want the default %q", got, RepoModeDefault)
	}
	if got := ParseRepoMode("cow"); got != RepoModeDefault {
		t.Errorf("ParseRepoMode(cow) = %q, want the default %q", got, RepoModeDefault)
	}
}

// The private work volume is an emptyDir, not a claim: it belongs to
// one review and disappears with the pod.
func TestBOOP551_ThePrivateWorkVolumeIsNotAPersistentClaim(t *testing.T) {
	vol := isolatedWorkVolume(30)
	if vol.PersistentVolumeClaim != nil {
		t.Errorf("the private work volume is a persistent claim")
	}
	if vol.EmptyDir == nil {
		t.Fatalf("the private work volume is not an emptyDir")
	}
	mount := isolatedWorkMount()
	if mount.Name != isolatedWorkVolumeName {
		t.Errorf("the mount names %q, want %q", mount.Name, isolatedWorkVolumeName)
	}
	// The mount is a sibling of the tenant PVC's mount, not a path
	// inside it: Kubernetes does not support one volume mounted under
	// another.
	if mount.MountPath == workMountPath || strings.HasPrefix(mount.MountPath, workMountPath+"/") {
		t.Errorf("the private work volume is mounted inside the tenant PVC's mount: %q", mount.MountPath)
	}
	var _ corev1.VolumeMount = mount
}
