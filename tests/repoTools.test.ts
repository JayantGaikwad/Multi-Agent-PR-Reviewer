import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_INSTRUCTIONS_MARKDOWN, parseInstructionsMarkdown } from '../src/config/loader.js';
import { createRepoTools } from '../src/tools/repoTools.js';

describe('repository agent tools', () => {
  const workspaceRoot = resolve(process.cwd());
  const instructions = parseInstructionsMarkdown(DEFAULT_INSTRUCTIONS_MARKDOWN);
  const tools = createRepoTools(workspaceRoot, instructions);

  it('prevents path traversal outside workspace root', async () => {
    const readTool = tools.find((t) => t.name === 'read_file_snippet')!;
    await expect(readTool.execute({ path: '../../etc/passwd' })).rejects.toThrow(/Access denied/);
  });

  it('reads file snippets and searches symbols within workspace', async () => {
    const readTool = tools.find((t) => t.name === 'read_file_snippet')!;
    const snippetRaw = await readTool.execute({
      path: 'package.json',
      startLine: 1,
      endLine: 10,
    });
    const snippet = JSON.parse(snippetRaw) as { content: string };
    expect(snippet.content).toContain('"pr-sentinel"');

    const searchTool = tools.find((t) => t.name === 'search_symbol')!;
    const searchRaw = await searchTool.execute({ symbol: 'PRReviewOrchestrator' });
    const search = JSON.parse(searchRaw) as { count: number };
    expect(search.count).toBeGreaterThan(0);
  });

  it('returns applicable instruction rules for a target file', async () => {
    const ruleTool = tools.find((t) => t.name === 'get_instruction_rules')!;
    const resRaw = await ruleTool.execute({ filePath: 'src/api/users.ts' });
    const res = JSON.parse(resRaw) as {
      globalRules: Array<{ id: string }>;
      pathInstructions: string[];
    };
    expect(res.globalRules.length).toBeGreaterThan(0);
    expect(res.pathInstructions.length).toBeGreaterThan(0);
  });
});
