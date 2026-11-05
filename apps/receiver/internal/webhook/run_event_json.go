package webhook

import (
	"bytes"
	"encoding/json"
	"errors"
)

// validateRunEventKeys rejects spelling variants and duplicate keys. Go's
// default JSON decoder accepts case-insensitive field names and later values
// for duplicate keys, neither of which is part of the wire contract.
func validateRunEventKeys(data []byte) error {
	d := json.NewDecoder(bytes.NewReader(data))
	if err := expectJSONDelim(d, '{'); err != nil {
		return err
	}
	seenEvents := false
	for d.More() {
		token, err := d.Token()
		if err != nil {
			return err
		}
		key, ok := token.(string)
		if !ok || key != "events" || seenEvents {
			return errors.New("unknown or duplicate batch field")
		}
		seenEvents = true
		if err := expectJSONDelim(d, '['); err != nil {
			return err
		}
		for d.More() {
			if err := validateRunEventObjectKeys(d); err != nil {
				return err
			}
		}
		if err := expectJSONDelim(d, ']'); err != nil {
			return err
		}
	}
	if !seenEvents {
		return errors.New("missing events")
	}
	return expectJSONDelim(d, '}')
}

func validateRunEventObjectKeys(d *json.Decoder) error {
	if err := expectJSONDelim(d, '{'); err != nil {
		return err
	}
	seen := make(map[string]bool)
	for d.More() {
		token, err := d.Token()
		if err != nil {
			return err
		}
		key, ok := token.(string)
		if !ok || seen[key] {
			return errors.New("duplicate event field")
		}
		switch key {
		case "event_id", "span_id", "parent_span_id", "kind", "status", "scope", "stage", "name", "model", "input_tokens", "output_tokens", "cost_usd", "duration_ms", "artifact_kind", "artifact_filename":
		default:
			return errors.New("unknown event field")
		}
		seen[key] = true
		var value json.RawMessage
		if err := d.Decode(&value); err != nil {
			return err
		}
		if bytes.Equal(value, []byte("null")) {
			return errors.New("null event field")
		}
	}
	if !seen["scope"] {
		return errors.New("missing scope")
	}
	return expectJSONDelim(d, '}')
}

func expectJSONDelim(d *json.Decoder, want json.Delim) error {
	token, err := d.Token()
	if err != nil {
		return err
	}
	if token != want {
		return errors.New("unexpected JSON shape")
	}
	return nil
}
