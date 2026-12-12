#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadAgentConfig, loadReviewInstructions } from '../config/loader.js';
import { parseUnifiedDiff } from '../diff/parser.js';
import { fetchGitHubPRContext, parseRepositorySlug } from '../github/client.js';
import { formatReportAsMarkdown, PRReviewOrchestrator } from '../workflow/orchestrator.js';

const execFileAsync = promisify(execFile);

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const MCP_TOOLS = [
  {
    name: 'review_pr',
    description:
      'Run the multi-agent instruction-driven PR reviewer against a git diff, local branch comparison, or GitHub PR number.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: {
          type: 'string',
          description: 'Absolute path to repository root (defaults to current working directory)',
        },
        baseBranch: {
          type: 'string',
          description: 'Git base branch to diff against (e.g. main)',
        },
        prNumber: {
          type: 'number',
          description: 'Optional GitHub PR number (requires GITHUB_TOKEN and repository)',
        },
        repository: {
          type: 'string',
          description: 'GitHub repo slug owner/repo (defaults to GITHUB_REPOSITORY)',
        },
        diffText: {
          type: 'string',
          description: 'Optional raw unified diff string to review directly',
        },
        provider: {
          type: 'string',
          enum: ['openai', 'gemini', 'anthropic', 'mock'],
          description: 'LLM provider override (use "mock" for zero-key heuristic/demo run)',
        },
      },
    },
  },
  {
    name: 'analyze_diff',
    description:
      'Parse a unified git diff and compute risk scores, line-numbered hunks, and skipped files without calling an LLM.',
    inputSchema: {
      type: 'object',
      properties: {
        diffText: { type: 'string', description: 'Unified git diff string' },
        workspaceRoot: { type: 'string', description: 'Optional workspace root for ignore rules' },
      },
      required: ['diffText'],
    },
  },
  {
    name: 'validate_instructions',
    description:
      'Load and validate .pr-agent.yml and .github/pr-review-instructions.md, returning parsed global rules and path-scoped rules.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Repository root directory' },
        instructionsPath: { type: 'string', description: 'Optional custom instructions file path' },
      },
    },
  },
];

function sendResponse(id: string | number | null | undefined, result: unknown): void {
  if (id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function sendError(id: string | number | null | undefined, code: number, message: string): void {
  if (id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

async function handleToolCall(name: string, args: Record<string, unknown>): Promise<string> {
  const workspaceRoot = resolve(String(args.workspaceRoot ?? process.cwd()));

  if (name === 'validate_instructions') {
    const config = await loadAgentConfig(workspaceRoot);
    const instructions = await loadReviewInstructions(
      workspaceRoot,
      args.instructionsPath ? String(args.instructionsPath) : config.instructionsPath
    );
    return JSON.stringify(
      {
        config,
        persona: instructions.persona,
        globalRulesCount: instructions.globalRules.length,
        globalRules: instructions.globalRules,
        pathRulesCount: instructions.pathRules.length,
        pathRules: instructions.pathRules,
      },
      null,
      2
    );
  }

  if (name === 'analyze_diff') {
    const config = await loadAgentConfig(workspaceRoot);
    const parsed = parseUnifiedDiff(String(args.diffText ?? ''), config.ignorePatterns);
    return JSON.stringify(
      {
        filesAnalyzed: parsed.files.length,
        skippedFiles: parsed.skippedFiles,
        files: parsed.files.map((f) => ({
          path: f.path,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          riskScore: f.riskScore,
          riskReasons: f.riskReasons,
        })),
      },
      null,
      2
    );
  }

  if (name === 'review_pr') {
    const orchestrator = new PRReviewOrchestrator();
    const provider = args.provider
      ? (String(args.provider) as 'openai' | 'gemini' | 'anthropic' | 'mock')
      : undefined;

    if (args.prNumber) {
      const token = process.env.GITHUB_TOKEN;
      const slug = String(args.repository ?? process.env.GITHUB_REPOSITORY ?? '');
      if (!token || !slug) {
        throw new Error('GITHUB_TOKEN and repository (owner/repo) are required for prNumber mode');
      }
      const { owner, repo } = parseRepositorySlug(slug);
      const cfg = await loadAgentConfig(workspaceRoot);
      const prContext = await fetchGitHubPRContext(
        { owner, repo, prNumber: Number(args.prNumber), token },
        cfg.ignorePatterns
      );
      const report = await orchestrator.run({
        workspaceRoot,
        prContext,
        configOverrides: provider ? { provider } : undefined,
      });
      return formatReportAsMarkdown(report);
    }

    let diffText = args.diffText ? String(args.diffText) : '';
    if (!diffText) {
      const base = String(args.baseBranch ?? 'main');
      const { stdout } = await execFileAsync('git', ['diff', `${base}...HEAD`], {
        cwd: workspaceRoot,
        maxBuffer: 10 * 1024 * 1024,
      });
      diffText = stdout;
    }

    const report = await orchestrator.run({
      workspaceRoot,
      diffText,
      configOverrides: provider ? { provider } : undefined,
    });

    return formatReportAsMarkdown(report);
  }

  throw new Error(`Unknown MCP tool: ${name}`);
}

export function startMcpServer(): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }

    try {
      switch (req.method) {
        case 'initialize':
          sendResponse(req.id, {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'pr-sentinel', version: '1.0.0' },
          });
          break;
        case 'notifications/initialized':
          break;
        case 'tools/list':
          sendResponse(req.id, { tools: MCP_TOOLS });
          break;
        case 'tools/call': {
          const params = req.params ?? {};
          const toolName = String(params.name ?? '');
          const args = (params.arguments as Record<string, unknown>) ?? {};
          const text = await handleToolCall(toolName, args);
          sendResponse(req.id, { content: [{ type: 'text', text }] });
          break;
        }
        default:
          if (req.id !== undefined) {
            sendError(req.id, -32601, `Method not found: ${req.method}`);
          }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (req.method === 'tools/call') {
        sendResponse(req.id, {
          isError: true,
          content: [{ type: 'text', text: msg }],
        });
      } else {
        sendError(req.id, -32603, msg);
      }
    }
  });
}

// Allow running standalone as `pr-sentinel-mcp` or `tsx src/mcp/server.ts`
const invokedScript = process.argv[1] ?? '';
if (invokedScript.endsWith('server.ts') || invokedScript.endsWith('server.js')) {
  startMcpServer();
}

// Keep unused readFile import clean if extended later
void readFile;
