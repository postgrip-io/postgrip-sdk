// Package taskerror sanitizes error text before the Worker publishes it to a
// PostGrip task: a fail reason, a failure message or a block reason.
//
// The rules are identical in every SDK language and are checked against the
// shared vectors in test/fixtures/task-error-sanitization.json. See
// docs/design/task-error-sanitization-20261201.md.
package taskerror

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	// MaxRunes bounds sanitized text, truncation marker included, in Unicode
	// code points.
	MaxRunes = 2048
	// TruncationMarker ends text that exceeded MaxRunes.
	TruncationMarker = "... [truncated]"
	// Redacted replaces a recognized credential.
	Redacted = "[REDACTED]"
)

var pattern = regexp.MustCompile(redactionPattern())

// Sanitize returns text safe to publish as task error text. It keeps at most
// MaxRunes code points of the input (invalid UTF-8 bytes read as U+FFFD),
// replaces each control character with a space, redacts recognized
// credentials in one pass, and bounds the result to MaxRunes code points
// including TruncationMarker.
func Sanitize(text string) string {
	var builder strings.Builder
	count := 0
	truncated := false
	for _, r := range text {
		if count == MaxRunes {
			truncated = true
			break
		}
		if isControl(r) {
			r = ' '
		}
		builder.WriteRune(r)
		count++
	}
	out := redact(builder.String())
	if truncated || utf8.RuneCountInString(out) > MaxRunes {
		runes := []rune(out)
		keep := MaxRunes - utf8.RuneCountInString(TruncationMarker)
		if len(runes) > keep {
			runes = runes[:keep]
		}
		out = string(runes) + TruncationMarker
	}
	return out
}

// isControl reports a Unicode Cc character: C0, DEL or C1.
func isControl(r rune) bool {
	return r < 0x20 || (r >= 0x7f && r <= 0x9f)
}

func redact(text string) string {
	matches := pattern.FindAllStringSubmatchIndex(text, -1)
	if matches == nil {
		return text
	}
	var builder strings.Builder
	last := 0
	for _, m := range matches {
		builder.WriteString(text[last:m[0]])
		switch {
		case m[2] >= 0: // private key block
			builder.WriteString(Redacted)
		case m[4] >= 0: // key/value: keep the key and separator
			builder.WriteString(text[m[4]:m[5]])
			builder.WriteString(redactedValue(text[m[6]:m[7]]))
		case m[8] >= 0: // authorization scheme: keep the scheme
			builder.WriteString(text[m[8]:m[11]])
			builder.WriteString(Redacted)
		default: // PostGrip credential
			builder.WriteString(Redacted)
		}
		last = m[1]
	}
	builder.WriteString(text[last:])
	return builder.String()
}

// redactedValue keeps the quotes of a quoted value.
func redactedValue(value string) string {
	switch value[0] {
	case '"':
		return `"` + Redacted + `"`
	case '\'':
		return `'` + Redacted + `'`
	}
	return Redacted
}

// redactionPattern builds the shared alternation. Leftmost-first matching
// picks, at the earliest position, a private key block, a key/value pair, an
// authorization scheme with its credential, or a PostGrip credential.
func redactionPattern() string {
	pem := `-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*)`
	scheme := `(?:` + caseless("bearer") + `|` + caseless("basic") + `)`
	credential := `[A-Za-z0-9._~+/=-]+`
	keyword := `(?:` + strings.Join([]string{
		caseless("token"), caseless("secret"), caseless("passwd"), caseless("password"),
		caseless("api") + `[_-]?` + caseless("key"), caseless("credential"),
		caseless("authorization"), caseless("cookie"),
	}, "|") + `)`
	key := keyword + `[A-Za-z0-9_-]*["']?[ ]*[:=][ ]*`
	value := `(?:"(?:[^"\\]|\\[\s\S])*"?|'(?:[^'\\]|\\[\s\S])*'?|` + pem + `|` + scheme + ` +` + credential +
		"|[^ \"'`,;&<>(){}\\[\\]]+)"
	return `(` + pem + `)|(` + key + `)(` + value + `)|\b(` + scheme + `)( +)` + credential +
		`|(?:pgt|pgss|pgsvc)_[A-Za-z0-9_-]+`
}

// caseless matches an ASCII word in any letter case, without Unicode case
// folding, so every language matches the same text.
func caseless(word string) string {
	var builder strings.Builder
	for _, r := range word {
		lower, upper := strings.ToLower(string(r)), strings.ToUpper(string(r))
		if lower == upper {
			builder.WriteString(regexp.QuoteMeta(string(r)))
			continue
		}
		builder.WriteString("[" + upper + lower + "]")
	}
	return builder.String()
}
