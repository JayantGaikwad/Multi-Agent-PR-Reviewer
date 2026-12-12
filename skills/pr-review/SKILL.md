---
name: pr-review
description: Run instruction-driven multi-agent code review on staged changes, a branch diff, or a GitHub Pull Request using PR Sentinel.
---

# PR Review Skill

Use this skill when the user wants an automated, instruction-compliant review of code changes before pushing or merging a Pull Request.

## Workflow
1. Validate repository instructions and config:
   ```bash
   npx tsx src/cli.ts validate
   ```
2. Run the multi-agent reviewer on the appropriate target:
   - Staged changes: `npx tsx src/cli.ts review --staged`
   - Current branch vs `main`: `npx tsx src/cli.ts review --base main`
   - Offline demo check: `npm run demo`
   - Remote GitHub PR: `npx tsx src/cli.ts review --pr <number> --repo <owner/repo>`
3. Inspect the `Verdict`, `File Risk Walkthrough`, `Findings` (with rule IDs and line numbers), and `Agent Execution Telemetry`.
4. Fix any `critical` or `high` findings that violate `.github/pr-review-instructions.md` before committing or merging.
