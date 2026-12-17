---
name: Bug Report
about: Something behaved differently from what the docs say it should do
title: ''
labels: bug
assignees: ''
---

<!--
Before filing: a security defect (a bypass, a fail-closed violation, evidence-chain
corruption) does NOT belong here — use GitHub private vulnerability reporting.
See SECURITY.md. Everything else is welcome.
-->

## Environment

- **llmveto version**: <!-- e.g. v0.18.3, or the commit SHA if running from source -->
- **OS**: <!-- Windows 11 / WSL2 Ubuntu 22.04 / macOS / Linux -->
- **Node.js version**: <!-- output of `node --version` -->
- **AI client**: <!-- OpenCode / Claude Code / Codex / OpenAI-compatible / other -->
- **Upstream provider**: <!-- direct OpenAI/Anthropic / a relay / custom base URL -->

## What happened

<!-- Error message, stack trace, the response the gateway returned, whatever you saw. -->

## What did you expect

<!-- What the docs (README / KNOWN-ISSUES / this repo's own messages) led you to expect. -->

## Steps to reproduce

1.
2.
3.

## Evidence records

<!--
Attach the relevant evidence JSONL lines with paths/usernames redacted.
Default location is `.llmveto/evidence/`; see docs/FEEDBACK.md § "Exporting Evidence for Analysis"
for the redaction and chain-verification commands. Do not paste raw evidence.
-->

## Additional context

<!-- Logs (`.llmveto/gateway.log`), client logs, or a minimal repro repo. -->
