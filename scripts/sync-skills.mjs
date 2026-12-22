#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SOURCE_REL = 'skills/references/orchestration.md';
export const TARGET_RELS = Object.freeze([
  'skills/tensa/SKILL.md',
  'skills/universal.md'
]);
export const BEGIN_MARKER = '<!-- BEGIN GENERATED: orchestration -->';
export const END_MARKER = '<!-- END GENERATED: orchestration -->';

export function renderGeneratedBlock(sourceText) {
  const trimmed = String(sourceText || '').replace(/\r\n/g, '\n').trim();
  if (!trimmed) throw new Error(`Shared orchestration source is empty: ${SOURCE_REL}`);
  return `${BEGIN_MARKER}\n${trimmed}\n${END_MARKER}`;
}

export function extractGeneratedBlock(docText, relPath = '') {
  const normalized = String(docText || '').replace(/\r\n/g, '\n');
  const firstBegin = normalized.indexOf(BEGIN_MARKER);
  const lastBegin = normalized.lastIndexOf(BEGIN_MARKER);
  const firstEnd = normalized.indexOf(END_MARKER);
  const lastEnd = normalized.lastIndexOf(END_MARKER);
  if (firstBegin < 0 || firstEnd < 0 || firstBegin !== lastBegin || firstEnd !== lastEnd || firstEnd <= firstBegin) {
    throw new Error(`Expected exactly one valid generated orchestration block in ${relPath || 'document'}`);
  }
  return normalized.slice(firstBegin + BEGIN_MARKER.length, firstEnd).trim();
}

export function applyGeneratedBlock(docText, sourceText, relPath = '') {
  const normalized = String(docText || '').replace(/\r\n/g, '\n');
  // Validate marker uniqueness and ordering before replacing.
  extractGeneratedBlock(normalized, relPath);
  const start = normalized.indexOf(BEGIN_MARKER);
  const end = normalized.indexOf(END_MARKER) + END_MARKER.length;
  return normalized.slice(0, start) + renderGeneratedBlock(sourceText) + normalized.slice(end);
}

export function syncSkills({ root = ROOT, check = false } = {}) {
  const sourcePath = resolve(root, SOURCE_REL);
  const sourceText = readFileSync(sourcePath, 'utf8');
  const outOfSync = [];
  const updated = [];
  for (const rel of TARGET_RELS) {
    const abs = resolve(root, rel);
    const before = readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
    const after = applyGeneratedBlock(before, sourceText, rel);
    if (before !== after) {
      outOfSync.push(rel);
      if (!check) {
        writeFileSync(abs, after, 'utf8');
        updated.push(rel);
      }
    }
  }
  return { ok: outOfSync.length === 0, outOfSync, updated };
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  const check = process.argv.includes('--check');
  const res = syncSkills({ check });
  if (check && !res.ok) {
    process.stderr.write(`Out-of-sync generated skill blocks: ${res.outOfSync.join(', ')}. Run: node scripts/sync-skills.mjs\n`);
    process.exit(1);
  }
  if (!check && res.updated.length) {
    console.log(`Synced orchestration block into: ${res.updated.join(', ')}`);
  }
}
