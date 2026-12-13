#!/usr/bin/env node
/**
 * Sync web/clean-urls-rules.js from Brave's open-source clean-urls.json list.
 * Usage:
 *   node scripts/update-clean-urls.mjs
 *   node scripts/update-clean-urls.mjs --from /path/to/clean-urls.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_URL =
  'https://raw.githubusercontent.com/brave/adblock-lists/master/brave-lists/clean-urls.json';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_PATH = path.resolve(__dirname, '..', 'web', 'clean-urls-rules.js');

async function loadRawJson() {
  const fromIdx = process.argv.indexOf('--from');
  if (fromIdx !== -1 && process.argv[fromIdx + 1]) {
    return fs.readFileSync(process.argv[fromIdx + 1], 'utf8');
  }
  const res = await fetch(SOURCE_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch ${SOURCE_URL}: HTTP ${res.status}`);
  }
  return await res.text();
}

const raw = await loadRawJson();
const parsed = JSON.parse(raw);
if (!Array.isArray(parsed) || parsed.length === 0) {
  throw new Error('Unexpected clean-urls.json format: expected non-empty array');
}

for (const entry of parsed) {
  if (!entry || !Array.isArray(entry.include) || !Array.isArray(entry.params)) {
    throw new Error('Invalid rule entry in clean-urls.json');
  }
}

const normalized = parsed.map((entry) => ({
  include: entry.include,
  exclude: Array.isArray(entry.exclude) ? entry.exclude : [],
  params: entry.params,
}));

const header = `// Auto-generated from Brave's open-source clean-urls.json ruleset.
// Source: ${SOURCE_URL}
// License: MPL-2.0 (https://github.com/brave/adblock-lists)
// Regenerate via: node scripts/update-clean-urls.mjs

export const BRAVE_CLEAN_URLS_RULES = `;

const output = `${header}${JSON.stringify(normalized, null, 2)};\n`;
fs.writeFileSync(OUT_PATH, output, 'utf8');
console.log(`Wrote ${normalized.length} rules (${output.length} bytes) to ${OUT_PATH}`);
