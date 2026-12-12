import type {
  AgentExecutionTrace,
  AgentTool,
  LLMMessage,
  LLMProvider,
  ToolCallRecord,
} from '../types/index.js';

export interface AgentRunOptions {
  agentName: string;
  role: string;
  systemPrompt: string;
  userPrompt: string;
  tools: AgentTool[];
  provider: LLMProvider;
  maxIterations: number;
  temperature?: number;
}

export interface AgentRunResult {
  rawOutput: string;
  trace: AgentExecutionTrace;
}

/**
 * Autonomous ReAct/Tool-Calling execution loop for an individual specialist agent.
 */
export async function runAgentLoop(options: AgentRunOptions): Promise<AgentRunResult> {
  const startedAt = Date.now();
  const toolMap = new Map(options.tools.map((t) => [t.name, t]));
  const toolRecords: ToolCallRecord[] = [];

  const messages: LLMMessage[] = [
    { role: 'system', content: options.systemPrompt },
    { role: 'user', content: options.userPrompt },
  ];

  let iterations = 0;
  let finalOutput = '';

  try {
    while (iterations < options.maxIterations) {
      iterations++;
      const isLastIteration = iterations === options.maxIterations;

      const response = await options.provider.complete({
        messages,
        tools: isLastIteration ? undefined : options.tools,
        temperature: options.temperature ?? 0.1,
        jsonMode: isLastIteration || options.tools.length === 0,
      });

      if (response.toolCalls.length === 0 || isLastIteration) {
        finalOutput = response.content;
        break;
      }

      messages.push({
        role: 'assistant',
        content: response.content || '',
        toolCalls: response.toolCalls,
      });

      for (const call of response.toolCalls) {
        const toolStart = Date.now();
        const tool = toolMap.get(call.name);
        let resultStr: string;

        if (!tool) {
          resultStr = JSON.stringify({ error: `Unknown tool: ${call.name}` });
        } else {
          try {
            resultStr = await tool.execute(call.arguments);
          } catch (err) {
            resultStr = JSON.stringify({
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        toolRecords.push({
          toolName: call.name,
          arguments: call.arguments,
          resultSummary: resultStr.slice(0, 160),
          durationMs: Date.now() - toolStart,
        });

        messages.push({
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          content: resultStr,
        });
      }
    }

    return {
      rawOutput: finalOutput,
      trace: {
        agentName: options.agentName,
        role: options.role,
        iterations,
        toolCalls: toolRecords,
        findingsCount: 0,
        durationMs: Date.now() - startedAt,
        status: 'completed',
      },
    };
  } catch (err) {
    return {
      rawOutput: '',
      trace: {
        agentName: options.agentName,
        role: options.role,
        iterations,
        toolCalls: toolRecords,
        findingsCount: 0,
        durationMs: Date.now() - startedAt,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

/**
 * Extracts JSON safely from markdown-fenced or raw LLM responses.
 */
export function extractJsonFromText<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const fencedMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fencedMatch?.[1]?.trim() ?? trimmed;

  try {
    return JSON.parse(candidate) as T;
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}
