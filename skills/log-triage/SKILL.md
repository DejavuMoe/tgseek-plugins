---
name: Log Triage
description: Triage incidents from logs and stack traces. Establish the likely cause, scope of impact, and the lowest-risk recovery step.
triggers:
  - triage logs
  - stack trace
  - incident triage
  - 日志排查
---

# Log Triage

Use the supplied logs and authorized context. Keep tokens, personal data, and request payloads out of quotations. Preserve timestamps, time zones, request IDs where safe, and exact error codes.

1. Establish the incident window. Group records by request or trace ID and identify the first actionable failure for each affected flow. Treat retry storms and downstream errors as possible consequences. Compare with a known-good request or a deployment timeline when available.
2. Estimate impact. Identify the affected operation, version, environment, and time window. State which users or requests are known to be affected and where evidence is missing.
3. Rank possible causes. For each plausible explanation, cite evidence for it and name the observation that would confirm or rule it out. Keep the root cause tentative until the evidence supports it.
4. Describe how to reproduce the observed failure in a controlled environment using sanitized inputs. Recommend the smallest reversible mitigation or fix, then name a signal that would verify recovery and a condition that would warrant rollback.

Return a short incident summary, impact, supporting evidence, and the next action. Ask for one specific missing log slice or metric when it would materially change the diagnosis.
