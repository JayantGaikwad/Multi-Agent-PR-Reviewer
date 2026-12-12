# 🛡️ PR Sentinel — Instruction-Driven Multi-Agent PR Reviewer

> **Eliminate repetitive daily PR review chores** with an autonomous, TypeScript-native multi-agent review pipeline that enforces your team's exact engineering rules across **GitHub Actions**, **Local CLI**, and **MCP-compatible AI Agents**.

[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![MCP Ready](https://img.shields.io/badge/MCP-Stdio%20Server-6E56CF)](./src/mcp/server.ts)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./package.json)

---

## 💡 Why PR Sentinel?

Every engineering team wastes hours every week manually checking Pull Requests for the same recurring issues: missing input validation, leaked tokens, `any` type escapes, empty `catch` blocks, or missing unit tests.

Instead of relying on a single generic LLM prompt, **PR Sentinel** implements a **multi-agent ReAct workflow**:

1. **Reads your team's playbook** (`.github/pr-review-instructions.md` + `.pr-agent.yml`) — including global severity rules and path-scoped rules (`src/api/**`, `src/db/**`).
2. **Parses & risk-scores the diff** — strips lockfiles/build artifacts, assigns exact line numbers (`[L42]`), and ranks risky files first.
3. **Fans out to 3 autonomous specialist agents in parallel** — each equipped with sandboxed repository inspection tools (`read_file_snippet`, `search_symbol`, `list_related_tests`, `get_instruction_rules`).
4. **Synthesizes & enforces a quality gate** — deduplicates findings, produces a file-by-file risk walkthrough, posts inline GitHub line comments, and exits non-zero if severity thresholds are breached.

---

## 🏗️ Agentic Architecture

```mermaid
flowchart TD
    A["Trigger: GitHub PR / Local Git Diff / MCP Client"] --> B["Config & Playbook Loader\n(.pr-agent.yml + pr-review-instructions.md)"]
    B --> C["Unified Diff Parser & Risk Scorer\n(Line-Numbered Hunks + Noise Filter)"]
    C --> D{"Parallel Specialist Fan-Out"}

    D --> E["Security & Secrets Agent\n(OWASP, Secrets, Auth, Sinks)"]
    D --> F["Architecture & Logic Agent\n(Types, Error Handling, Perf, Rules)"]
    D --> G["Testing & Quality Agent\n(Test Coverage, Cleanliness)"]

    E <--> T["Sandboxed Repo Tools\nread_file_snippet | search_symbol\nlist_related_tests | get_instruction_rules"]
    F <--> T
    G <--> T

    E --> H["Lead Review Synthesizer\n(Deduplicate, Rank, Format)"]
    F --> H
    G --> H

    H --> I{"Quality Gate\n(failOnSeverity)"}
    I -->|Pass| J["APPROVE / COMMENT\nMarkdown Report + Inline PR Comments"]
    I -->|Fail| K["REQUEST_CHANGES\nNon-Zero Exit + Actionable Fixes"]
```

---

## ⚡ Quick Start (Zero-Config 30-Second Demo)

Try the full multi-agent workflow **offline with zero API keys** using the built-in `mock` agent provider:

```bash
npm install
npm run build
npm run demo
```

This runs all 3 specialist agents + the synthesizer against a sample vulnerable auth controller diff, demonstrating tool execution telemetry, rule IDs, risk walkthroughs, and quality gate enforcement.

---

## 🔌 All-Agentic Ecosystem Support

PR Sentinel is built to plug directly into every modern developer and agentic workflow:

| Integration | File / Command | Purpose |
| --- | --- | --- |
| **Local CLI** | `npx tsx src/cli.ts review --staged` | Catch issues *before* pushing commits |
| **GitHub Action** | [`.github/workflows/pr-review.yml`](./.github/workflows/pr-review.yml) & [`action.yml`](./action.yml) | Auto-review PRs & post inline comments |
| **MCP Server** | [`.mcp.json`](./.mcp.json) & [`src/mcp/server.ts`](./src/mcp/server.ts) | Expose `review_pr`, `analyze_diff`, `validate_instructions` to IDEs/agents |
| **Agent Skill** | [`skills/pr-review/SKILL.md`](./skills/pr-review/SKILL.md) | Reusable skill for Antigravity, Claude Code, Codex, or Cursor |
| **Repo Agent Guide** | [`AGENTS.md`](./AGENTS.md) | Architecture & verification conventions for coding agents |

---

## 📜 Custom Review Instructions (`.github/pr-review-instructions.md`)

Define your team's exact standards in plain Markdown with optional rule IDs, severity levels, and glob-based path scopes:

```markdown
## Persona
You are a pragmatic senior staff engineer reviewing pull requests.

## Global Rules
- [RULE-SEC-01 | critical | security] Never commit hardcoded secrets or tokens.
- [RULE-ARCH-01 | high | architecture] Avoid TypeScript `any` in production code.
- [RULE-TEST-01 | medium | testing] New business logic must include automated tests.

## Path Rules
### src/api/**, src/routes/**
- Validate request payloads with Zod schemas before processing.
- Verify authentication checks exist on mutating endpoints.
```

Configure execution behavior in [`.pr-agent.yml`](./.pr-agent.yml):

```yaml
version: 1
provider: openai          # openai | gemini | anthropic | mock
model: gpt-4o-mini
maxIterationsPerAgent: 6
failOnSeverity: high      # critical | high | medium | low | info | none
autoApproveWhenClean: false
enabledAgents:
  - security
  - architecture
  - testing
```

---

## 🛠️ CLI Usage

```bash
# Scaffold .pr-agent.yml and .github/pr-review-instructions.md in any repo
npx tsx src/cli.ts init

# Validate config and inspect parsed rules
npx tsx src/cli.ts validate

# Review staged git changes before committing
npx tsx src/cli.ts review --staged

# Review current branch against main
npx tsx src/cli.ts review --base main

# Review a GitHub PR and post summary + line-level inline comments
GITHUB_TOKEN=ghp_... OPENAI_API_KEY=sk-... \
  npx tsx src/cli.ts review --pr 42 --repo owner/repo --post

# Output structured JSON for CI pipelines or dashboards
npx tsx src/cli.ts review --demo --format json
```

### Supported LLM Providers
Switch providers via `.pr-agent.yml`, `--provider`, or `PR_AGENT_PROVIDER`:
- **OpenAI / OpenAI-Compatible** (`OPENAI_API_KEY`, optional `OPENAI_BASE_URL` for OpenRouter, Azure, Ollama, Groq)
- **Google Gemini** (`GEMINI_API_KEY`)
- **Anthropic Claude** (`ANTHROPIC_API_KEY`)
- **Mock / Offline Engine** (`mock`) — deterministic tool-calling + static heuristics for testing and demos

---

## 🧠 Model Context Protocol (MCP) Server

Run PR Sentinel as a stdio MCP server so AI assistants can invoke PR reviews natively:

```bash
npm run mcp
```

Exposed MCP tools:
1. `review_pr` — Run the full multi-agent pipeline on a local git diff, branch, raw diff, or GitHub PR.
2. `analyze_diff` — Parse diffs into line-numbered hunks and compute risk scores without calling an LLM.
3. `validate_instructions` — Parse and verify `.pr-agent.yml` and `.github/pr-review-instructions.md`.

---

## 📁 Project Structure

```text
├── .github/
│   ├── pr-review-instructions.md   # Team rules, persona, and path-scoped instructions
│   └── workflows/
│       ├── ci.yml                  # Typecheck, build, test, and demo CI
│       └── pr-review.yml           # Automated GitHub PR review workflow
├── skills/pr-review/SKILL.md       # Portable Agent Skill definition
├── src/
│   ├── agent/runner.ts             # Bounded ReAct tool-calling execution loop
│   ├── agents/specialists.ts       # Security, Architecture, Testing & Synthesizer agents
│   ├── config/loader.ts            # Zod-validated YAML config & Markdown rule parser
│   ├── diff/parser.ts              # Unified diff parser, line mapper & risk scorer
│   ├── github/client.ts            # Native fetch GitHub REST PR & inline comment client
│   ├── llm/provider.ts             # OpenAI, Gemini, Anthropic & Mock provider adapters
│   ├── mcp/server.ts               # JSON-RPC 2.0 stdio MCP server
│   ├── tools/repoTools.ts          # Workspace-sandboxed tools for autonomous agents
│   ├── types/index.ts              # Strict TypeScript domain contracts
│   ├── workflow/orchestrator.ts    # Parallel fan-out orchestrator & quality gate
│   ├── cli.ts                      # Developer CLI
│   └── index.ts                    # Programmatic SDK exports
├── tests/                          # Vitest unit & multi-agent integration tests
├── .mcp.json                       # MCP server registration
├── .pr-agent.yml                   # Agent workflow configuration
├── action.yml                      # Reusable composite GitHub Action
├── AGENTS.md                       # Repository guide for coding agents
└── package.json
```

---

## 🧪 Verification & Tests

```bash
npm run typecheck   # Strict TypeScript checks (noImplicitOverride, noUncheckedIndexedAccess)
npm run build       # Compile ESM + type declarations to dist/
npm test            # Run Vitest unit & multi-agent orchestration suite
npm run demo        # Execute end-to-end demo review
```

---

## 📄 License

MIT
