package taskerror

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

type vectorFile struct {
	RedactionPattern string `json:"redaction_pattern"`
	MaxCodePoints    int    `json:"max_code_points"`
	TruncationMarker string `json:"truncation_marker"`
	Vectors          []struct {
		Name               string   `json:"name"`
		Input              string   `json:"input"`
		Repeat             int      `json:"repeat"`
		Expected           *string  `json:"expected"`
		ExpectedPrefix     string   `json:"expected_prefix"`
		ExpectedSuffix     string   `json:"expected_suffix"`
		ExpectedCodePoints int      `json:"expected_code_points"`
		MustNotContain     []string `json:"must_not_contain"`
	} `json:"vectors"`
}

// The shared vectors in test/fixtures/task-error-sanitization run unchanged in
// every SDK language.
func TestSharedSanitizationVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "test", "fixtures", "task-error-sanitization", "vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var file vectorFile
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	if file.RedactionPattern != pattern.String() {
		t.Fatalf("redaction pattern differs from the shared one:\n%s\n%s", pattern.String(), file.RedactionPattern)
	}
	if file.MaxCodePoints != MaxRunes || file.TruncationMarker != TruncationMarker {
		t.Fatalf("fixture bound %d %q, want %d %q", file.MaxCodePoints, file.TruncationMarker, MaxRunes, TruncationMarker)
	}
	if len(file.Vectors) == 0 {
		t.Fatal("no vectors")
	}
	for _, vector := range file.Vectors {
		t.Run(vector.Name, func(t *testing.T) {
			repeat := vector.Repeat
			if repeat == 0 {
				repeat = 1
			}
			got := Sanitize(strings.Repeat(vector.Input, repeat))
			if vector.Expected != nil && got != *vector.Expected {
				t.Fatalf("Sanitize = %q, want %q", got, *vector.Expected)
			}
			if !strings.HasPrefix(got, vector.ExpectedPrefix) || !strings.HasSuffix(got, vector.ExpectedSuffix) {
				t.Fatalf("Sanitize = %q, want prefix %q and suffix %q", got, vector.ExpectedPrefix, vector.ExpectedSuffix)
			}
			if vector.ExpectedCodePoints != 0 && utf8.RuneCountInString(got) != vector.ExpectedCodePoints {
				t.Fatalf("Sanitize has %d code points, want %d", utf8.RuneCountInString(got), vector.ExpectedCodePoints)
			}
			for _, forbidden := range vector.MustNotContain {
				if strings.Contains(got, forbidden) {
					t.Fatalf("Sanitize = %q, contains %q", got, forbidden)
				}
			}
			if again := Sanitize(got); utf8.RuneCountInString(again) > MaxRunes {
				t.Fatalf("resanitized text exceeds the bound: %d", utf8.RuneCountInString(again))
			}
		})
	}
}

func TestSanitizeReplacesInvalidUTF8(t *testing.T) {
	if got := Sanitize("bad \xff\xfe byte"); got != "bad �� byte" || !utf8.ValidString(got) {
		t.Fatalf("Sanitize = %q", got)
	}
}

// Redaction runs on at most MaxRunes code points, so a very large message
// costs little.
func TestSanitizeBoundsWorkOnHugeInput(t *testing.T) {
	huge := strings.Repeat("token-----BEGIN PRIVATE KEY-----", 1<<16)
	started := time.Now()
	got := Sanitize(huge)
	if utf8.RuneCountInString(got) > MaxRunes || !strings.HasSuffix(got, TruncationMarker) {
		t.Fatalf("Sanitize length %d, suffix %q", utf8.RuneCountInString(got), got[len(got)-20:])
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("Sanitize took %s", elapsed)
	}
}
