---
name: Code Review
description: Review a code change for correctness, security, edge cases, and maintainability. Return actionable findings ranked by severity.
triggers: [code review, review this diff, 代码审查]
---

# Code Review

Start with the stated goal and the changed code. Read the relevant callers, tests, and data contracts when they are available. Separate regressions introduced by the change from pre-existing issues.

1. Check correctness. Trace the normal path, invalid and empty input, failure partway through an operation, and retries or concurrent requests where relevant. Check compatibility with existing callers and stored data.
2. Check security. Follow untrusted data to validation, authorization, storage, and output. Flag missing checks, exposure of sensitive data, and failures that silently grant access.
3. Check maintainability. Look for conflicting sources of truth, duplicated logic with diverging behavior, and complexity that obscures correctness. Identify gaps in tests that would allow a concrete regression to pass.

Report findings in severity order. Use **Critical** for credible compromise or widespread data loss, **High** for a likely serious regression, **Medium** for a bounded user-visible failure, and **Low** for an actionable issue with limited impact. For each finding, give the file and line if available, the conditions that trigger it, what breaks, and the smallest reasonable correction. Label conclusions that depend on missing context. If there are no actionable findings, say so and state the most important areas you could not verify.
