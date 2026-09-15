package webhook

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

func newInClusterClient() (kubernetes.Interface, error) {
	config, err := newRestConfig()
	if err != nil {
		return nil, err
	}
	return kubernetes.NewForConfig(config)
}

// newRestConfig returns the in-cluster *rest.Config, falling
// back to KUBECONFIG when running out-of-cluster (tests
// and a developer's local setup). Used by both the typed
// client (newInClusterClient) and the dynamic client
// (BOOP-240, the IngressRoute controller). Centralising the
// fallback keeps both code paths agreeing on the same source
// of truth — a developer running the receiver against a
// local kubeconfig gets the same CRs that the cluster
// would see in production.
func newRestConfig() (*rest.Config, error) {
	if config, err := rest.InClusterConfig(); err == nil {
		return config, nil
	} else if kubeconfig := os.Getenv("KUBECONFIG"); kubeconfig != "" {
		cfg, kerr := loadKubeconfig(kubeconfig)
		if kerr != nil {
			return nil, fmt.Errorf("in-cluster: %w; kubeconfig: %w", err, kerr)
		}
		return cfg, nil
	} else {
		return nil, fmt.Errorf("in-cluster: %w", err)
	}
}

// isNotFound reports whether err is a Kubernetes "not found" error of any kind.
func isNotFound(err error) bool {
	if err == nil {
		return false
	}
	return apierrors.IsNotFound(err)
}

// isAlreadyExists reports whether err is the Kubernetes
// "already exists" error returned when a Create collides with a
// resource of the same name. Used to close the TOCTOU window
// between claimJobSlot and createJob (see L1 in the security
// review): two simultaneous deliveries for the same head SHA both
// see the slot as free, then race to Create. The loser gets
// AlreadyExists and is treated as a duplicate.
func isAlreadyExists(err error) bool {
	if err == nil {
		return false
	}
	return apierrors.IsAlreadyExists(err)
}

func loadKubeconfig(path string) (*rest.Config, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	cfg, err := clientcmd.BuildConfigFromFlags("", abs)
	if err != nil {
		return nil, errors.Join(errors.New("build kubeconfig"), err)
	}
	return cfg, nil
}
