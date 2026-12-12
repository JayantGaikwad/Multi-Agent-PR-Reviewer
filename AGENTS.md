# AGENTS.md — Coding Agent Guide for PR Sentinel

This repository implements **PR Sentinel**, a TypeScript multi-agent Pull Request review engine with CLI, GitHub Action, and MCP server interfaces.

## Architecture Overview
- `src/config/loader.ts` — Loads `.pr-agent.yml` and parses `.github/pr-review-instructions.md` into typed global & path-scoped rules.
- `src/diff/parser.ts` — Parses unified git diffs into line-numbered hunks with automated risk scoring.
- `src/tools/repoTools.ts` — Workspace-sandboxed tools (`read_file_snippet`, `search_symbol`, `list_related_tests`, `get_instruction_rules`) invoked autonomously by specialist agents.
- `src/agent/runner.ts` — Bounded ReAct/tool-calling loop (`runAgentLoop`) with structured JSON extraction.
- `src/agents/specialists.ts` — Parallel specialist agents (`Security`, `Architecture`, `Testing`) + `Lead Review Synthesizer`.
- `src/workflow/orchestrator.ts` — Main `PRReviewOrchestrator` pipeline, quality gate evaluation, and Markdown formatter.
- `src/github/client.ts` — Native `fetch` GitHub REST API integration for PR diffs and inline review comments.
- `src/mcp/server.ts` — Stdio JSON-RPC 2.0 MCP server exposing `review_pr`, `analyze_diff`, and `validate_instructions`.

## Engineering Conventions
1. Use strict ESM imports with `.js` extensions in TypeScript source (`NodeNext` module resolution).
2. Validate external inputs, configs, and LLM JSON outputs using `zod`.
3. Never use `any`; prefer `unknown` with runtime schema validation.
4. Keep path access inside `src/tools/repoTools.ts` strictly confined to `workspaceRoot`.

## Verification Commands
```bash
npm run typecheck
npm run build
npm test
npm run demo
```
