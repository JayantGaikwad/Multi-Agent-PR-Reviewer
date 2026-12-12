import { describe, expect, it } from 'vitest';
import {
  getApplicableRulesForFile,
  matchGlob,
  parseInstructionsMarkdown,
} from '../src/config/loader.js';

const SAMPLE_INSTRUCTIONS = `# PR Review Instructions

## Persona
Strict security-first staff engineer.

## Global Rules
- [RULE-SEC-01 | critical | security] Never commit hardcoded secrets.
- [RULE-TS-01 | high | architecture | src/**/*.ts] Avoid explicit any in TypeScript files.

## Path Rules
### src/api/**, src/routes/**
- Validate all request bodies with Zod schemas.

## Summary Guidelines
Be brief and actionable.
`;

describe('config and instructions loader', () => {
  it('matches globs accurately across nested directories', () => {
    expect(matchGlob('src/api/users/login.ts', 'src/api/**')).toBe(true);
    expect(matchGlob('src/utils/math.ts', 'src/api/**')).toBe(false);
    expect(matchGlob('package-lock.json', '**/package-lock.json')).toBe(true);
    expect(matchGlob('apps/web/package-lock.json', '**/package-lock.json')).toBe(true);
  });

  it('parses global rules, path-scoped rules, and persona from markdown', () => {
    const parsed = parseInstructionsMarkdown(SAMPLE_INSTRUCTIONS);

    expect(parsed.persona).toContain('Strict security-first');
    expect(parsed.globalRules).toHaveLength(2);
    expect(parsed.globalRules[0]!.id).toBe('RULE-SEC-01');
    expect(parsed.globalRules[0]!.severity).toBe('critical');
    expect(parsed.globalRules[1]!.appliesTo).toEqual(['src/**/*.ts']);
    expect(parsed.pathRules).toHaveLength(1);

    const apiRules = getApplicableRulesForFile('src/api/login.ts', parsed);
    expect(apiRules.globalRules).toHaveLength(2);
    expect(apiRules.pathInstructions).toEqual(['Validate all request bodies with Zod schemas.']);

    const docRules = getApplicableRulesForFile('docs/readme.md', parsed);
    expect(docRules.globalRules).toHaveLength(1);
    expect(docRules.pathInstructions).toEqual([]);
  });
});
