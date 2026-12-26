// Package conformance loads the TypeScript SDK's conformance vectors for the
// tests. They live in packages/sdk/conformance, outside this module, so a copy
// of the module without the repository around it (a user's go test all)
// skips them. The repository's own CI sets WHK_CONFORMANCE_REQUIRED=1, which
// turns a missing file into a failure.
package conformance

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// Read returns a repository file by its path from the vectors' directory
// (such as "../src/templates.ts"). A missing one skips the test, or fails it
// when WHK_CONFORMANCE_REQUIRED is 1.
func Read(t testing.TB, path string) []byte {
	t.Helper()
	_, file, _, _ := runtime.Caller(0)
	// packages/sdk-go/internal/conformance -> packages/sdk/conformance
	data, err := os.ReadFile(filepath.Join(filepath.Dir(file), "..", "..", "..", "sdk", "conformance", path))
	if errors.Is(err, fs.ErrNotExist) && os.Getenv("WHK_CONFORMANCE_REQUIRED") != "1" {
		t.Skipf("%v; run the tests from the webhooks-cc repository", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// Load reads one vector file (such as "signing.json") into v. version is the
// format the test was written for, 0 for a file that names none.
func Load(t testing.TB, name string, version int, v any) {
	t.Helper()
	data := Read(t, name)
	var format struct {
		Version int `json:"version"`
	}
	if err := json.Unmarshal(data, &format); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	if format.Version != version {
		t.Fatalf("%s is format version %d; this test reads version %d", name, format.Version, version)
	}
	if err := json.Unmarshal(data, v); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}
