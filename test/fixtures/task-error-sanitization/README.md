# Task error sanitization vectors

Shared by the Go (`go/agent/internal/taskerror`), TypeScript
(`typescript/test/agent/task-error.test.ts`) and Python
(`python/test/agent/test_task_error.py`) sanitizer tests, as specified in
[the task error sanitization design](../../../docs/design/task-error-sanitization-20261201.md).

`vectors.json` holds the `redaction_pattern` every SDK must build exactly, the
code point bound, the truncation marker and the `vectors`. A vector's input is
`input` repeated `repeat` times (default 1). Its sanitized text equals
`expected`, or starts with `expected_prefix`, ends with `expected_suffix` and
has `expected_code_points` code points; it contains no `must_not_contain`
entry.
