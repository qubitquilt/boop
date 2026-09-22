// Package personas embeds the platform-authored persona
// fixtures (BOOP-291b). The JSON bodies are versioned with
// the receiver image; the seed (internal/store) inserts them
// idempotently on first start, and editing a persona is a
// PATCH through the admin API — never a fixture edit.
package personas

import "embed"

//go:embed direct.json lighthearted.json formal.json
var FS embed.FS
