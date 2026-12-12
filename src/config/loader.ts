import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import type {
  AgentConfig,
  PathRule,
  ReviewCategory,
  ReviewInstructions,
  ReviewRule,
  Severity,
} from '../types/index.js';

const SeveritySchema = z.enum(['critical', 'high', 'medium', 'low', 'info']);
const SpecialistSchema = z.enum(['security', 'architecture', 'testing']);

const AgentConfigSchema = z.object({
  version: z.number().int().positive().default(1),
  provider: z.enum(['openai', 'gemini', 'anthropic', 'mock']).default('openai'),
  model: z.string().min(1).default('gpt-4o-mini'),
  baseUrl: z.string().optional(),
  maxIterationsPerAgent: z.number().int().min(1).max(15).default(6),
  maxFilesPerReview: z.number().int().min(1).max(100).default(25),
  failOnSeverity: z.union([SeveritySchema, z.literal('none')]).default('high'),
  autoApproveWhenClean: z.boolean().default(false),
  ignorePatterns: z
    .array(z.string())
    .default([
      '**/package-lock.json',
      '**/pnpm-lock.yaml',
      '**/yarn.lock',
      '**/*.min.js',
      '**/*.map',
      'dist/**',
      'coverage/**',
    ]),
  enabledAgents: z.array(SpecialistSchema).default(['security', 'architecture', 'testing']),
  instructionsPath: z.string().default('.github/pr-review-instructions.md'),
  github: z
    .object({
      postInlineComments: z.boolean().default(true),
      maxInlineComments: z.number().int().min(1).max(50).default(20),
      collapseLowSeverity: z.boolean().default(true),
    })
    .default({}),
});

export const DEFAULT_CONFIG: AgentConfig = AgentConfigSchema.parse({});

export const DEFAULT_INSTRUCTIONS_MARKDOWN = `# PR Review Instructions

## Persona
You are a pragmatic senior staff engineer reviewing pull requests. Prioritize correctness, security, maintainability, and explicit adherence to team standards over stylistic nitpicks.

## Global Rules
- [RULE-SEC-01 | critical | security] Never commit hardcoded secrets, API keys, tokens, or private credentials.
- [RULE-SEC-02 | high | security] Validate and sanitize all untrusted inputs at boundaries; avoid dynamic SQL/shell interpolation.
- [RULE-ARCH-01 | high | architecture] Enforce strict TypeScript typing; avoid \`any\` unless explicitly justified with a comment.
- [RULE-ERR-01 | medium | logic] Handle promise rejections and external I/O errors explicitly without silent empty catch blocks.
- [RULE-TEST-01 | medium | testing] New business logic or bug fixes must include or update corresponding automated tests.
- [RULE-PERF-01 | medium | performance] Avoid N+1 I/O calls inside loops; batch or parallelize independent async operations.

## Path Rules
### src/api/**, src/routes/**
- Validate request payloads with runtime schemas before processing.
- Verify authentication and authorization checks exist on mutating endpoints.

### src/db/**, src/repositories/**
- Use parameterized queries or query builders; never concatenate user input into queries.

## Summary Guidelines
Provide a concise executive summary, a file-by-file risk walkthrough, and actionable fixes with code suggestions where possible.
`;

/**
 * Matches a repository relative path against a simple glob pattern (*, **, ?).
 */
export function matchGlob(filePath: string, pattern: string): boolean {
  const normalizedPath = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const normalizedPattern = pattern.replace(/\\/g, '/').replace(/^\.\//, '');

  const escaped = normalizedPattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000GLOBSTAR_SLASH\u0000')
    .replace(/\*\*/g, '\u0000GLOBSTAR\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000GLOBSTAR_SLASH\u0000/g, '(?:.+/)?')
    .replace(/\u0000GLOBSTAR\u0000/g, '.*');

  const regex = new RegExp(`^${escaped}$`);
  return regex.test(normalizedPath);
}

export function isIgnoredPath(filePath: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchGlob(filePath, pattern));
}

export async function loadAgentConfig(
  workspaceRoot: string,
  configPath?: string,
  overrides?: Partial<AgentConfig>
): Promise<AgentConfig> {
  const candidatePath = resolve(workspaceRoot, configPath ?? '.pr-agent.yml');
  let rawParsed: Record<string, unknown> = {};

  if (existsSync(candidatePath)) {
    const content = await readFile(candidatePath, 'utf8');
    const parsed = YAML.parse(content);
    if (parsed && typeof parsed === 'object') {
      rawParsed = parsed as Record<string, unknown>;
    }
  }

  const envProvider = process.env.PR_AGENT_PROVIDER as AgentConfig['provider'] | undefined;
  const envModel = process.env.PR_AGENT_MODEL;
  const envBaseUrl = process.env.OPENAI_BASE_URL;

  const merged = {
    ...rawParsed,
    ...(envProvider ? { provider: envProvider } : {}),
    ...(envModel ? { model: envModel } : {}),
    ...(envBaseUrl ? { baseUrl: envBaseUrl } : {}),
    ...overrides,
  };

  return AgentConfigSchema.parse(merged);
}

/**
 * Parses a structured markdown instruction playbook into typed rules and path scopes.
 */
export function parseInstructionsMarkdown(markdown: string): ReviewInstructions {
  const sections = splitMarkdownSections(markdown);

  const persona =
    sections.get('persona')?.trim() ||
    'You are a pragmatic senior staff engineer reviewing pull requests for correctness, security, and maintainability.';

  const summaryGuidelines =
    sections.get('summary guidelines')?.trim() ||
    'Provide a concise summary, risk walkthrough, and actionable code suggestions.';

  const globalRules = parseGlobalRules(sections.get('global rules') ?? '');
  const pathRules = parsePathRules(sections.get('path rules') ?? '');

  return {
    persona,
    summaryGuidelines,
    globalRules,
    pathRules,
    rawMarkdown: markdown,
  };
}

export async function loadReviewInstructions(
  workspaceRoot: string,
  instructionsPath: string
): Promise<ReviewInstructions> {
  const fullPath = resolve(workspaceRoot, instructionsPath);
  if (!existsSync(fullPath)) {
    return parseInstructionsMarkdown(DEFAULT_INSTRUCTIONS_MARKDOWN);
  }
  const content = await readFile(fullPath, 'utf8');
  return parseInstructionsMarkdown(content);
}

export function getApplicableRulesForFile(
  filePath: string,
  instructions: ReviewInstructions
): { globalRules: ReviewRule[]; pathInstructions: string[] } {
  const globalRules = instructions.globalRules.filter((rule) => {
    if (!rule.appliesTo || rule.appliesTo.length === 0) return true;
    return rule.appliesTo.some((pattern) => matchGlob(filePath, pattern));
  });

  const pathInstructions: string[] = [];
  for (const pathRule of instructions.pathRules) {
    const patterns = pathRule.pattern
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (patterns.some((pattern) => matchGlob(filePath, pattern))) {
      pathInstructions.push(...pathRule.instructions);
    }
  }

  return { globalRules, pathInstructions };
}

function splitMarkdownSections(markdown: string): Map<string, string> {
  const map = new Map<string, string>();
  const lines = markdown.split(/\r?\n/);
  let currentHeader = '';
  let buffer: string[] = [];

  for (const line of lines) {
    const match = /^##\s+(.+)$/.exec(line.trim());
    if (match && match[1]) {
      if (currentHeader) {
        map.set(currentHeader.toLowerCase(), buffer.join('\n').trim());
      }
      currentHeader = match[1].trim();
      buffer = [];
    } else if (currentHeader) {
      buffer.push(line);
    }
  }

  if (currentHeader) {
    map.set(currentHeader.toLowerCase(), buffer.join('\n').trim());
  }

  return map;
}

function parseGlobalRules(sectionBody: string): ReviewRule[] {
  const rules: ReviewRule[] = [];
  const lines = sectionBody.split(/\r?\n/);

  let autoIdx = 1;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('-')) continue;

    const structuredMatch =
      /^-\s*\[([A-Z0-9-]+)\s*\|\s*(critical|high|medium|low|info)\s*\|\s*([a-z-]+)(?:\s*\|\s*([^\]]+))?\]\s*(.+)$/i.exec(
        line
      );

    if (structuredMatch) {
      const id = structuredMatch[1]!.trim();
      const severity = structuredMatch[2]!.toLowerCase() as Severity;
      const category = normalizeCategory(structuredMatch[3]!.toLowerCase());
      const appliesToRaw = structuredMatch[4]?.trim();
      const description = structuredMatch[5]!.trim();
      rules.push({
        id,
        title: description.slice(0, 72),
        description,
        severity,
        category,
        appliesTo: appliesToRaw
          ? appliesToRaw
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined,
      });
    } else {
      const description = line.replace(/^-\s*/, '').trim();
      if (description) {
        rules.push({
          id: `RULE-${String(autoIdx++).padStart(2, '0')}`,
          title: description.slice(0, 72),
          description,
          severity: 'medium',
          category: 'instruction-violation',
        });
      }
    }
  }

  return rules;
}

function parsePathRules(sectionBody: string): PathRule[] {
  const pathRules: PathRule[] = [];
  const lines = sectionBody.split(/\r?\n/);
  let currentPattern = '';
  let currentInstructions: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const headerMatch = /^###\s+(.+)$/.exec(line);
    if (headerMatch && headerMatch[1]) {
      if (currentPattern && currentInstructions.length > 0) {
        pathRules.push({ pattern: currentPattern, instructions: currentInstructions });
      }
      currentPattern = headerMatch[1].trim();
      currentInstructions = [];
    } else if (currentPattern && line.startsWith('-')) {
      const text = line.replace(/^-\s*/, '').trim();
      if (text) currentInstructions.push(text);
    }
  }

  if (currentPattern && currentInstructions.length > 0) {
    pathRules.push({ pattern: currentPattern, instructions: currentInstructions });
  }

  return pathRules;
}

function normalizeCategory(raw: string): ReviewCategory {
  const valid: ReviewCategory[] = [
    'security',
    'architecture',
    'logic',
    'performance',
    'testing',
    'maintainability',
    'instruction-violation',
  ];
  return valid.includes(raw as ReviewCategory)
    ? (raw as ReviewCategory)
    : 'instruction-violation';
}
