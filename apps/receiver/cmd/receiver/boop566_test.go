package main

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"os"
	"os/exec"
	"strings"
	"testing"
)

// BOOP-566: the isolation setting is read at boot, and a setting the
// receiver cannot use stops the boot.
//
// The guard exists because the failure it prevents is silent. A
// runtime class with no node behind it, or a node selection the API
// server rejects, leaves every review pending with no error to read:
// the review looks stuck and the tenant reads it as a product
// failure. Refusing to boot turns that into a startup error the
// operator can act on.
//
// main() calls os.Exit, so the boot cannot run in-process: the test
// binary re-runs itself with the boot environment set, and the parent
// asserts what the child did.

// bootEnvKey is the marker the child process looks for. The child
// runs the boot instead of the assertions.
const bootEnvKey = "BOOP_TEST_BOOT_ISOLATION"

// bootPrivateKeyPEM mints a throwaway RSA key for the boot. The
// receiver parses the key before it reads the isolation setting, and
// the key never leaves the process: it is generated per run and
// handed to the child through the environment.
func bootPrivateKeyPEM(t *testing.T) string {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate an rsa key: %v", err)
	}
	return string(pem.EncodeToMemory(&pem.Block{
		Type:  "RSA PRIVATE KEY",
		Bytes: x509.MarshalPKCS1PrivateKey(key),
	}))
}

// bootEnv builds the child's environment: the parent's, minus the
// keys the boot owns, plus the ones the case sets. A key the case
// does not mention is dropped, so the parent's environment cannot
// decide the outcome.
func bootEnv(t *testing.T, set map[string]string) []string {
	t.Helper()
	drop := map[string]bool{
		"WEBHOOK_SECRET":            true,
		"BOOP_JOB_TOKEN_SECRET":     true,
		"BOOP_SESSION_JWT_SECRET":   true,
		"BOOP_RUNNER_ISOLATION":     true,
		"BOOP_RUNNER_RUNTIME_CLASS": true,
		"BOOP_RUNNER_NODE_SELECTOR": true,
		"GITHUB_APP_ID":             true,
		"GITHUB_APP_PRIVATE_KEY":    true,
		bootEnvKey:                  true,
	}
	env := make([]string, 0, len(os.Environ())+len(set))
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if !drop[key] {
			env = append(env, entry)
		}
	}
	for key, value := range set {
		env = append(env, key+"="+value)
	}
	return env
}

// runBoot runs the receiver's boot in a child process and returns
// what the boot printed.
func runBoot(t *testing.T, set map[string]string) (string, error) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=TestBOOP566_TheIsolationSettingIsReadAtBoot")
	cmd.Env = bootEnv(t, set)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

// TestBOOP566_TheIsolationSettingIsReadAtBoot proves an isolation
// setting the receiver cannot use stops the boot, and that a usable
// one lets the boot continue.
func TestBOOP566_TheIsolationSettingIsReadAtBoot(t *testing.T) {
	if os.Getenv(bootEnvKey) == "1" {
		main()
		return
	}

	const guard = "the runner isolation setting is not usable"

	cases := []struct {
		name     string
		set      map[string]string
		wantStop bool
	}{
		{
			name: "a node selection the api server would reject",
			set: map[string]string{
				"BOOP_RUNNER_ISOLATION":     "1",
				"BOOP_RUNNER_RUNTIME_CLASS": "gvisor",
				"BOOP_RUNNER_NODE_SELECTOR": "boop.qubitquilt.dev/g visor=true",
			},
			wantStop: true,
		},
		{
			name: "the flag on with no node selection",
			set: map[string]string{
				"BOOP_RUNNER_ISOLATION":     "1",
				"BOOP_RUNNER_RUNTIME_CLASS": "gvisor",
				"BOOP_RUNNER_NODE_SELECTOR": "",
			},
			wantStop: true,
		},
		{
			name: "a usable setting lets the boot continue",
			set: map[string]string{
				"BOOP_RUNNER_ISOLATION":     "1",
				"BOOP_RUNNER_RUNTIME_CLASS": "gvisor",
				"BOOP_RUNNER_NODE_SELECTOR": "boop.qubitquilt.dev/gvisor=true",
			},
			wantStop: false,
		},
		{
			name: "the flag off ignores the other two",
			set: map[string]string{
				"BOOP_RUNNER_ISOLATION":     "0",
				"BOOP_RUNNER_RUNTIME_CLASS": "gvisor",
				"BOOP_RUNNER_NODE_SELECTOR": "boop.qubitquilt.dev/g visor=true",
			},
			wantStop: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			set := map[string]string{
				bootEnvKey:               "1",
				"GITHUB_APP_ID":          "1",
				"GITHUB_APP_PRIVATE_KEY": bootPrivateKeyPEM(t),
			}
			for key, value := range tc.set {
				set[key] = value
			}
			out, err := runBoot(t, set)
			if err == nil {
				t.Fatalf("the receiver booted to completion:\n%s", out)
			}
			stopped := strings.Contains(out, guard)
			if stopped != tc.wantStop {
				t.Fatalf("the boot stopped at the isolation guard = %v, want %v:\n%s", stopped, tc.wantStop, out)
			}
			if tc.wantStop {
				return
			}
			// The boot got past the isolation guard and stopped
			// at the next boot-required setting instead.
			if !strings.Contains(out, "WEBHOOK_SECRET is required") {
				t.Fatalf("the boot did not reach the next boot-required setting:\n%s", out)
			}
		})
	}
}
