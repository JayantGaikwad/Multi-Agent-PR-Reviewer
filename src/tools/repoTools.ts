import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { basename, extname, relative, resolve } from 'node:path';
import { getApplicableRulesForFile } from '../config/loader.js';
import type { AgentTool, ReviewInstructions } from '../types/index.js';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.next', 'build']);

/**
 * Ensures a requested file path cannot escape the workspace root.
 */
function resolveSafeWorkspacePath(workspaceRoot: string, targetPath: string): string {
  const root = resolve(workspaceRoot);
  const resolved = resolve(root, targetPath);
  const rel = relative(root, resolved);
  if (rel.startsWith('..') || resolve(rel) === rel) {
    throw new Error(`Access denied: path "${targetPath}" escapes workspace root`);
  }
  return resolved;
}

async function walkFiles(dir: string, limit = 400): Promise<string[]> {
  const collected: string[] = [];

  async function visit(current: string): Promise<void> {
    if (collected.length >= limit) return;
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (collected.length >= limit) break;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          await visit(resolve(current, entry.name));
        }
      } else if (entry.isFile()) {
        collected.push(resolve(current, entry.name));
      }
    }
  }

  await visit(dir);
  return collected;
}

export function createRepoTools(
  workspaceRoot: string,
  instructions: ReviewInstructions
): AgentTool[] {
  const readFileSnippet: AgentTool = {
    name: 'read_file_snippet',
    description:
      'Read lines from a file in the repository to inspect surrounding context, imports, types, or error handling.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path' },
        startLine: { type: 'number', description: '1-based start line (default 1)' },
        endLine: { type: 'number', description: '1-based end line (default startLine + 80)' },
      },
      required: ['path'],
    },
    execute: async (args) => {
      const relPath = String(args.path ?? '');
      const start = Math.max(1, Number(args.startLine ?? 1));
      const end = Math.max(start, Number(args.endLine ?? start + 80));

      const fullPath = resolveSafeWorkspacePath(workspaceRoot, relPath);
      if (!existsSync(fullPath)) {
        return JSON.stringify({ error: `File not found in workspace: ${relPath}` });
      }

      const content = await readFile(fullPath, 'utf8');
      const lines = content.split(/\r?\n/);
      const slice = lines.slice(start - 1, Math.min(end, lines.length));
      const numbered = slice.map((line, i) => `${start + i}: ${line}`).join('\n');

      return JSON.stringify({
        path: relPath,
        totalLines: lines.length,
        range: `${start}-${Math.min(end, lines.length)}`,
        content: numbered,
      });
    },
  };

  const searchSymbol: AgentTool = {
    name: 'search_symbol',
    description:
      'Search where a function, class, type, or identifier is defined or referenced across repository source files.',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Identifier or substring to search for' },
        maxMatches: { type: 'number', description: 'Maximum matches to return (default 15)' },
      },
      required: ['symbol'],
    },
    execute: async (args) => {
      const symbol = String(args.symbol ?? '').trim();
      if (symbol.length < 2) {
        return JSON.stringify({ error: 'Symbol must be at least 2 characters' });
      }
      const maxMatches = Math.min(30, Math.max(1, Number(args.maxMatches ?? 15)));
      const files = await walkFiles(workspaceRoot);
      const matches: Array<{ file: string; line: number; text: string }> = [];

      for (const file of files) {
        if (matches.length >= maxMatches) break;
        const ext = extname(file);
        if (!['.ts', '.tsx', '.js', '.jsx', '.mjs', '.yml', '.yaml', '.md'].includes(ext)) {
          continue;
        }
        const content = await readFile(file, 'utf8');
        if (!content.includes(symbol)) continue;
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i]!.includes(symbol)) {
            matches.push({
              file: relative(workspaceRoot, file).replace(/\\/g, '/'),
              line: i + 1,
              text: lines[i]!.trim().slice(0, 140),
            });
            if (matches.length >= maxMatches) break;
          }
        }
      }

      return JSON.stringify({ symbol, count: matches.length, matches });
    },
  };

  const listRelatedTests: AgentTool = {
    name: 'list_related_tests',
    description: 'Find automated test files in the repository that relate to a modified source file.',
    parameters: {
      type: 'object',
      properties: {
        sourcePath: { type: 'string', description: 'Path of the modified source file' },
      },
      required: ['sourcePath'],
    },
    execute: async (args) => {
      const sourcePath = String(args.sourcePath ?? '');
      const stem = basename(sourcePath).replace(/\.(ts|tsx|js|jsx|mjs)$/, '');
      const files = await walkFiles(workspaceRoot);

      const allTests = files
        .map((f) => relative(workspaceRoot, f).replace(/\\/g, '/'))
        .filter((f) => /\.(test|spec)\.(ts|tsx|js|jsx|mjs)$/.test(f) || f.startsWith('tests/'));

      const directMatches = allTests.filter((f) =>
        f.toLowerCase().includes(stem.toLowerCase())
      );

      return JSON.stringify({
        sourcePath,
        directMatches,
        totalTestFilesInRepo: allTests.length,
        sampleTestFiles: allTests.slice(0, 10),
      });
    },
  };

  const getInstructionRules: AgentTool = {
    name: 'get_instruction_rules',
    description:
      'Retrieve the team global rules and path-scoped review instructions applicable to a specific file.',
    parameters: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Repository relative file path' },
      },
      required: ['filePath'],
    },
    execute: async (args) => {
      const filePath = String(args.filePath ?? '');
      const { globalRules, pathInstructions } = getApplicableRulesForFile(filePath, instructions);
      return JSON.stringify({
        filePath,
        globalRules: globalRules.map((r) => ({
          id: r.id,
          severity: r.severity,
          category: r.category,
          description: r.description,
        })),
        pathInstructions,
      });
    },
  };

  return [readFileSnippet, searchSymbol, listRelatedTests, getInstructionRules];
}
