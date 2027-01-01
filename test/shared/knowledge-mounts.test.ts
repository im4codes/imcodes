import { describe, expect, it } from 'vitest';
import {
  KNOWLEDGE_DELTA_CLOSE,
  KNOWLEDGE_DELTA_OPEN,
  KNOWLEDGE_DOCS_BLOCK_CLOSE,
  KNOWLEDGE_DOCS_BLOCK_OPEN,
  KNOWLEDGE_MOUNT_INLINE_DOC_LIMIT,
  KNOWLEDGE_MOUNT_MODES,
  KNOWLEDGE_MOUNT_SCOPE_TYPES,
  KNOWLEDGE_MOUNT_TARGET_TYPES,
  SEARCH_MEMORY_SOURCES,
  formatKnowledgeBaseL0FolderLine,
  formatKnowledgeDocL0Line,
  isKnowledgeMountMode,
  isKnowledgeMountScopeType,
  isKnowledgeMountTargetType,
  normalizeKnowledgeMountScopeId,
  normalizeSearchMemorySources,
  renderKnowledgeDeltaBlock,
  renderKnowledgeDeltaBlockWithMeta,
  renderKnowledgeDocsBlock,
  type KnowledgeL0Entry,
} from '../../shared/knowledge-mounts.js';
import { estimateMemoryTokens } from '../../shared/important-memory.js';

describe('shared/knowledge-mounts', () => {
  it('validates scopes, target types, modes, and scopeIds', () => {
    expect(isKnowledgeMountScopeType('user')).toBe(true);
    expect(isKnowledgeMountScopeType('org_unit')).toBe(true);
    expect(isKnowledgeMountScopeType('project')).toBe(true);
    expect(isKnowledgeMountScopeType('invalid')).toBe(false);

    expect(isKnowledgeMountTargetType('cloud_doc')).toBe(true);
    expect(isKnowledgeMountTargetType('cloud_folder')).toBe(true);
    expect(isKnowledgeMountTargetType('external_source')).toBe(false);

    expect(isKnowledgeMountMode('active')).toBe(true);
    expect(isKnowledgeMountMode('exclude')).toBe(true);
    expect(isKnowledgeMountMode('pin')).toBe(false);

    expect(normalizeKnowledgeMountScopeId(KNOWLEDGE_MOUNT_SCOPE_TYPES.USER, 'ignored')).toBe('');
    expect(normalizeKnowledgeMountScopeId(KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT, '  repo/app  ')).toBe('repo/app');
    expect(KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER).toBe('cloud_folder');
    expect(KNOWLEDGE_MOUNT_MODES.EXCLUDE).toBe('exclude');
    expect(KNOWLEDGE_MOUNT_INLINE_DOC_LIMIT).toBe(15);
  });

  it('normalizes search_memory sources and includeKnowledge override (default includes memory, knowledge, and history)', () => {
    expect(normalizeSearchMemorySources(undefined)).toEqual(['memory', 'knowledge', 'history']);
    expect(normalizeSearchMemorySources(undefined, false)).toEqual(['memory', 'history']);
    expect(normalizeSearchMemorySources(['memory', 'knowledge'])).toEqual(['memory', 'knowledge']);
    expect(normalizeSearchMemorySources(['memory', 'history'], true)).toEqual(['memory', 'history', 'knowledge']);
    expect(normalizeSearchMemorySources(['knowledge'])).toEqual([SEARCH_MEMORY_SOURCES.KNOWLEDGE]);
    expect(normalizeSearchMemorySources(['knowledge'], false)).toEqual([]);
    expect(normalizeSearchMemorySources(['bogus'])).toEqual(['memory', 'knowledge', 'history']);
  });

  it('formats L0 folder and doc lines safely without delimiter injection', () => {
    const folderLine = formatKnowledgeBaseL0FolderLine({
      folderId: 'f_123',
      name: 'Cloud [Ops] | <Prod>\nGuide',
      accessibleDocCount: 52,
      sampleDocNames: ['Runbook A', 'Runbook B', 'Runbook C', 'Runbook D'],
      scopeLabel: 'dept:infra',
      shared: true,
    });
    expect(folderLine).toContain('[KnowledgeBase: Cloud Ops Prod Guide | folder=f_123 | 52 docs | sample: Runbook A, Runbook B, Runbook C]');
    expect(folderLine).not.toContain('Runbook D');
    expect(folderLine).toContain('[dept:infra, shared]');
    expect(folderLine).not.toContain('\n');

    const docLine = formatKnowledgeDocL0Line({
      docId: 'cdoc_abc',
      name: 'Architecture.md',
      summary: 'Core <system>\nnotes',
      scopeLabel: 'project:app',
    });
    expect(docLine).toContain('[CloudDoc: Architecture.md | id=cdoc_abc]');
    expect(docLine).toContain('[project:app]');
    expect(docLine).not.toContain('<system>');
  });

  it('renders deterministic <knowledge-docs> strictly within maxTokens', () => {
    const entries: KnowledgeL0Entry[] = Array.from({ length: 40 }, (_, i) => ({
      kind: 'doc' as const,
      docId: `cdoc_${String(i).padStart(2, '0')}`,
      name: `Document_${i}.md`,
      folderPath: 'Docs',
      summary: 'Detailed operational instructions and deployment checklists for production clusters.',
      scopeType: 'project' as const,
      scopeId: 'repo/app',
      shared: false,
      indexStatus: 'indexed' as const,
      updatedAt: 1000 + i,
    }));
    const block = renderKnowledgeDocsBlock(entries, { maxTokens: 350 });
    expect(block.startsWith(KNOWLEDGE_DOCS_BLOCK_OPEN)).toBe(true);
    expect(block.endsWith(KNOWLEDGE_DOCS_BLOCK_CLOSE)).toBe(true);
    expect(estimateMemoryTokens(block)).toBeLessThanOrEqual(350);
    expect(block).toContain('more mounted entries omitted by budget');
    expect(renderKnowledgeDocsBlock(entries, { maxTokens: 0 })).toBe('');
    expect(renderKnowledgeDocsBlock([], { maxTokens: 500 })).toBe('');
  });

  it('renders compact <knowledge-delta> with sanitized removals and exact deliveredSeqs on truncation', () => {
    const delta = renderKnowledgeDeltaBlock([
      {
        key: 'folder:f1',
        change: 'added',
        kind: 'folder',
        targetId: 'f1',
        name: '云科运维',
        scopeType: 'org_unit',
        scopeId: 'ou_1',
        accessibleDocCount: 24,
      },
      {
        key: 'doc:d1',
        change: 'removed',
        kind: 'doc',
        targetId: 'd1',
        name: 'Secret.md',
        scopeType: 'project',
        scopeId: 'p1',
        summary: 'MUST NOT APPEAR',
      },
    ]);
    expect(delta.startsWith(KNOWLEDGE_DELTA_OPEN)).toBe(true);
    expect(delta.endsWith(KNOWLEDGE_DELTA_CLOSE)).toBe(true);
    expect(delta).toContain('[added] [KnowledgeBase: 云科运维 | folder=f1 | 24 docs]');
    expect(delta).toContain('[removed] doc=d1 [project:p1]');
    expect(delta).not.toContain('Secret.md');
    expect(delta).not.toContain('MUST NOT APPEAR');

    const many = Array.from({ length: 18 }, (_, i) => ({
      seq: i + 10,
      item: {
        key: `doc:d_${i}`,
        change: 'added' as const,
        kind: 'doc' as const,
        targetId: `d_${i}`,
        name: `LongDocument_${i}.md`,
        scopeType: 'project' as const,
        scopeId: 'p1',
        summary: 'Very detailed operational checklist and verification notes to consume budget quickly.',
      },
    }));
    const meta = renderKnowledgeDeltaBlockWithMeta(many, { maxTokens: 200 });
    expect(meta.truncated).toBe(true);
    expect(meta.deliveredSeqs.length).toBeGreaterThan(0);
    expect(meta.deliveredSeqs.length).toBeLessThan(many.length);
    expect(meta.text).toContain('more mount updates pending');
    // Unrendered tail seqs must NEVER be included in deliveredSeqs.
    expect(meta.deliveredSeqs).not.toContain(27);
  });
});
