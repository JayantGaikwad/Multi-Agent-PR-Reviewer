import type {
  AgentTool,
  LLMCompletionResponse,
  LLMMessage,
  LLMProvider,
  LLMToolCall,
} from '../types/index.js';

export interface ProviderFactoryOptions {
  provider: 'openai' | 'gemini' | 'anthropic' | 'mock';
  model: string;
  baseUrl?: string;
}

export function createLLMProvider(options: ProviderFactoryOptions): LLMProvider {
  switch (options.provider) {
    case 'openai': {
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        throw new Error(
          'OPENAI_API_KEY is required when provider is "openai". Set PR_AGENT_PROVIDER=mock for offline demo mode.'
        );
      }
      return new OpenAICompatibleProvider({
        apiKey,
        model: options.model,
        baseUrl: options.baseUrl ?? 'https://api.openai.com/v1',
      });
    }
    case 'gemini': {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        throw new Error(
          'GEMINI_API_KEY is required when provider is "gemini". Set PR_AGENT_PROVIDER=mock for offline demo mode.'
        );
      }
      return new GeminiProvider({ apiKey, model: options.model });
    }
    case 'anthropic': {
      const apiKey = process.env.ANTHROPIC_API_KEY;
      if (!apiKey) {
        throw new Error(
          'ANTHROPIC_API_KEY is required when provider is "anthropic". Set PR_AGENT_PROVIDER=mock for offline demo mode.'
        );
      }
      return new AnthropicProvider({ apiKey, model: options.model });
    }
    case 'mock':
    default:
      return new MockAgentProvider();
  }
}

export class OpenAICompatibleProvider implements LLMProvider {
  readonly name = 'openai';
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;

  constructor(opts: { apiKey: string; model: string; baseUrl: string }) {
    this.apiKey = opts.apiKey;
    this.model = opts.model;
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
  }

  async complete(params: {
    messages: LLMMessage[];
    tools?: AgentTool[];
    temperature?: number;
    jsonMode?: boolean;
  }): Promise<LLMCompletionResponse> {
    const formattedMessages = params.messages.map((m) => {
      if (m.role === 'tool') {
        return {
          role: 'tool',
          tool_call_id: m.toolCallId,
          content: m.content,
        };
      }
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        return {
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments),
            },
          })),
        };
      }
      return { role: m.role, content: m.content };
    });

    const body: Record<string, unknown> = {
      model: this.model,
      messages: formattedMessages,
      temperature: params.temperature ?? 0.1,
    };

    if (params.tools && params.tools.length > 0) {
      body.tools = params.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
      body.tool_choice = 'auto';
    } else if (params.jsonMode) {
      body.response_format = { type: 'json_object' };
    }

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`OpenAI API error (${res.status}): ${errText}`);
    }

    const data = (await res.json()) as {
      choices: Array<{
        finish_reason: string;
        message: {
          content: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };

    const choice = data.choices[0];
    if (!choice) {
      throw new Error('OpenAI API returned zero choices');
    }

    const toolCalls: LLMToolCall[] = (choice.message.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: safeJsonParse(tc.function.arguments),
    }));

    return {
      content: choice.message.content ?? '',
      toolCalls,
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
    };
  }
}

export class GeminiProvider implements LLMProvider {
  readonly name = 'gemini';
  private readonly apiKey: string;
  private readonly model: string;

  constructor(opts: { apiKey: string; model: string }) {
    this.apiKey = opts.apiKey;
    this.model = opts.model;
  }

  async complete(params: {
    messages: LLMMessage[];
    tools?: AgentTool[];
    temperature?: number;
    jsonMode?: boolean;
  }): Promise<LLMCompletionResponse> {
    const systemMessage = params.messages.find((m) => m.role === 'system')?.content;
    const contents = params.messages
      .filter((m) => m.role !== 'system')
      .map((m) => {
        if (m.role === 'tool') {
          return {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: m.toolName ?? 'tool',
                  response: { result: m.content },
                },
              },
            ],
          };
        }
        if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
          return {
            role: 'model',
            parts: m.toolCalls.map((tc) => ({
              functionCall: {
                name: tc.name,
                args: tc.arguments,
              },
            })),
          };
        }
        return {
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        };
      });

    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        temperature: params.temperature ?? 0.1,
        ...(params.jsonMode && (!params.tools || params.tools.length === 0)
          ? { responseMimeType: 'application/json' }
          : {}),
      },
    };

    if (systemMessage) {
      body.systemInstruction = { parts: [{ text: systemMessage }] };
    }

    if (params.tools && params.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: params.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      this.model
    )}:generateContent?key=${encodeURIComponent(this.apiKey)}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini API error (${res.status}): ${errText}`);
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
    };

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const textParts: string[] = [];
    const toolCalls: LLMToolCall[] = [];

    parts.forEach((part, idx) => {
      if (part.text) textParts.push(part.text);
      if (part.functionCall) {
        toolCalls.push({
          id: `gemini-call-${Date.now()}-${idx}`,
          name: part.functionCall.name,
          arguments: part.functionCall.args ?? {},
        });
      }
    });

    return {
      content: textParts.join('\n'),
      toolCalls,
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
    };
  }
}

export class AnthropicProvider implements LLMProvider {
  readonly name = 'anthropic';
  private readonly apiKey: string;
  private readonly model: string;

  constructor(opts: { apiKey: string; model: string }) {
    this.apiKey = opts.apiKey;
    this.model = opts.model;
  }

  async complete(params: {
    messages: LLMMessage[];
    tools?: AgentTool[];
    temperature?: number;
  }): Promise<LLMCompletionResponse> {
    const systemMessage = params.messages.find((m) => m.role === 'system')?.content;
    const messages = params.messages
      .filter((m) => m.role !== 'system')
      .map((m) => {
        if (m.role === 'tool') {
          return {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: m.toolCallId,
                content: m.content,
              },
            ],
          };
        }
        if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
          return {
            role: 'assistant',
            content: m.toolCalls.map((tc) => ({
              type: 'tool_use',
              id: tc.id,
              name: tc.name,
              input: tc.arguments,
            })),
          };
        }
        return { role: m.role, content: m.content };
      });

    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: 4096,
      temperature: params.temperature ?? 0.1,
      messages,
    };

    if (systemMessage) body.system = systemMessage;
    if (params.tools && params.tools.length > 0) {
      body.tools = params.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Anthropic API error (${res.status}): ${errText}`);
    }

    const data = (await res.json()) as {
      content: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
    };

    const textParts: string[] = [];
    const toolCalls: LLMToolCall[] = [];

    for (const block of data.content) {
      if (block.type === 'text' && block.text) textParts.push(block.text);
      if (block.type === 'tool_use' && block.id && block.name) {
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments: block.input ?? {},
        });
      }
    }

    return {
      content: textParts.join('\n'),
      toolCalls,
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
    };
  }
}

/**
 * Deterministic multi-step tool-calling mock agent provider.
 * Lets users run `npm run demo` and full agentic integration tests with zero API keys.
 */
export class MockAgentProvider implements LLMProvider {
  readonly name = 'mock';

  async complete(params: {
    messages: LLMMessage[];
    tools?: AgentTool[];
  }): Promise<LLMCompletionResponse> {
    const systemMsg = params.messages[0]?.content ?? '';
    const userMsg = params.messages[1]?.content ?? '';
    const hasToolResults = params.messages.some((m) => m.role === 'tool');

    // Step 1: Demonstrate autonomous tool usage before producing findings
    if (!hasToolResults && params.tools && params.tools.length > 0) {
      const firstFileMatch = /### File: ([^\s(]+)/.exec(userMsg);
      const targetFile = firstFileMatch?.[1] ?? 'src/index.ts';

      if (systemMsg.includes('Security')) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'mock-tool-sec-1',
              name: 'get_instruction_rules',
              arguments: { filePath: targetFile },
            },
          ],
          finishReason: 'tool_calls',
        };
      }

      if (systemMsg.includes('Testing')) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'mock-tool-test-1',
              name: 'list_related_tests',
              arguments: { sourcePath: targetFile },
            },
          ],
          finishReason: 'tool_calls',
        };
      }

      if (systemMsg.includes('Architecture')) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'mock-tool-arch-1',
              name: 'get_instruction_rules',
              arguments: { filePath: targetFile },
            },
          ],
          finishReason: 'tool_calls',
        };
      }
    }

    // Synthesizer final pass
    if (systemMsg.includes('Lead Review Synthesizer')) {
      const candidateMatch = /"findings"\s*:\s*(\[[\s\S]*?\])\s*,\s*"files"/m.exec(userMsg);
      let findings: Array<Record<string, unknown>> = [];
      if (candidateMatch?.[1]) {
        try {
          findings = JSON.parse(candidateMatch[1]) as Array<Record<string, unknown>>;
        } catch {
          findings = [];
        }
      }

      const fileMatches = [...userMsg.matchAll(/"path":\s*"([^"]+)"/g)].map((m) => m[1]!);
      const uniqueFiles = [...new Set(fileMatches)];

      return {
        content: JSON.stringify({
          summary:
            findings.length > 0
              ? `Automated multi-agent review identified ${findings.length} actionable issue(s) across ${uniqueFiles.length} file(s), enforcing team security, architecture, and testing instructions.`
              : `All ${uniqueFiles.length} modified file(s) passed security, architecture, and testing instruction checks cleanly.`,
          walkthrough: uniqueFiles.map((file) => ({
            file,
            changeSummary: `Reviewed diff hunks and verified compliance with repository instructions.`,
            riskLevel: findings.some((f) => f.file === file && (f.severity === 'critical' || f.severity === 'high'))
              ? 'high'
              : findings.some((f) => f.file === file)
                ? 'medium'
                : 'low',
          })),
          findings,
        }),
        toolCalls: [],
        finishReason: 'stop',
      };
    }

    // Specialist heuristic inspection over diff lines
    const findings = inspectDiffHeuristics(systemMsg, userMsg);
    return {
      content: JSON.stringify({ findings }),
      toolCalls: [],
      finishReason: 'stop',
    };
  }
}

function inspectDiffHeuristics(
  systemPrompt: string,
  userPrompt: string
): Array<Record<string, unknown>> {
  const findings: Array<Record<string, unknown>> = [];
  const fileSections = userPrompt.split(/(?=### File: )/);

  for (const section of fileSections) {
    const fileMatch = /^### File: ([^\s(]+)/.exec(section);
    if (!fileMatch) continue;
    const file = fileMatch[1]!;
    const lines = section.split(/\r?\n/);

    for (const line of lines) {
      const addedLineMatch = /^\+\s*\[L(\d+)\]\s*(.*)$/.exec(line);
      if (!addedLineMatch) continue;
      const lineNum = Number.parseInt(addedLineMatch[1]!, 10);
      const code = addedLineMatch[2]!;

      if (systemPrompt.includes('Security')) {
        if (/(password|secret|api_?key|token)\s*[:=]\s*['"`][^'"`]{6,}/i.test(code)) {
          findings.push({
            file,
            line: lineNum,
            severity: 'critical',
            category: 'security',
            title: 'Hardcoded secret or credential detected',
            description:
              'A credential-like string literal was added directly in source code, violating secret management rules.',
            suggestion: 'Load credentials from environment variables or a secret manager.',
            ruleId: 'RULE-SEC-01',
            confidence: 0.96,
          });
        }
        if (/SELECT\s+.*\$\{|`SELECT\s+.*`|\+\s*req\.(body|query|params)/i.test(code)) {
          findings.push({
            file,
            line: lineNum,
            severity: 'high',
            category: 'security',
            title: 'Potential SQL injection via string interpolation',
            description:
              'Query string appears to interpolate dynamic input directly instead of using parameterized bindings.',
            suggestion: 'Use parameterized queries or prepared statements (e.g., db.query(sql, [param])).',
            ruleId: 'RULE-SEC-02',
            confidence: 0.91,
          });
        }
        if (/\b(eval|execSync)\s*\(/.test(code)) {
          findings.push({
            file,
            line: lineNum,
            severity: 'high',
            category: 'security',
            title: 'Dangerous dynamic execution sink',
            description: 'Using eval() or execSync() on untrusted input introduces remote code execution risk.',
            suggestion: 'Avoid dynamic code evaluation; use safe parsers or execFile with explicit arg arrays.',
            ruleId: 'RULE-SEC-02',
            confidence: 0.89,
          });
        }
      }

      if (systemPrompt.includes('Architecture')) {
        if (/:\s*any\b|\bas\s+any\b/.test(code) && /\.(ts|tsx)$/.test(file)) {
          findings.push({
            file,
            line: lineNum,
            severity: 'high',
            category: 'architecture',
            title: 'Unchecked TypeScript `any` type usage',
            description:
              'Using `any` bypasses TypeScript compile-time type safety and violates strict typing instructions.',
            suggestion: 'Replace `any` with `unknown` + Zod validation or an explicit interface.',
            ruleId: 'RULE-ARCH-01',
            confidence: 0.92,
          });
        }
        if (/catch\s*\([^)]*\)\s*\{\s*\}/.test(code)) {
          findings.push({
            file,
            line: lineNum,
            severity: 'medium',
            category: 'logic',
            title: 'Silent empty catch block',
            description:
              'Swallowing exceptions silently hides runtime failures and complicates debugging.',
            suggestion: 'Log the error with context or rethrow a domain-specific error.',
            ruleId: 'RULE-ERR-01',
            confidence: 0.9,
          });
        }
      }

      if (systemPrompt.includes('Testing')) {
        if (/\bconsole\.log\s*\(/.test(code) && !/cli|demo|logger/i.test(file)) {
          findings.push({
            file,
            line: lineNum,
            severity: 'low',
            category: 'maintainability',
            title: 'Debug console.log left in production path',
            description: 'Direct console.log statements should use the structured logger or be removed before merge.',
            suggestion: 'Remove debug logging or replace with structured logger.',
            confidence: 0.8,
          });
        }
      }
    }

    // Testing specialist check: new source file without matching test in diff
    if (
      systemPrompt.includes('Testing') &&
      /^src\/.*\.ts$/.test(file) &&
      !file.endsWith('.d.ts') &&
      !userPrompt.includes('.test.ts') &&
      !userPrompt.includes('.spec.ts')
    ) {
      findings.push({
        file,
        line: 1,
        severity: 'medium',
        category: 'testing',
        title: 'Modified business logic lacks corresponding test changes',
        description:
          'Source files were modified in this PR without any accompanying unit or integration test updates.',
        suggestion: 'Add unit tests covering the new logic and edge cases under tests/.',
        ruleId: 'RULE-TEST-01',
        confidence: 0.82,
      });
    }
  }

  return findings;
}

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
