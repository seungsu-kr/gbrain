/**
 * BL #037 — Engine slug normalization audit + behavioral verification.
 *
 * Background: putPage normalizes incoming slug via validateSlug() (lowercase),
 * but ~25 other engine methods (getPage, addLink, addTag, traverseGraph, etc.)
 * historically did NOT normalize → case-sensitive SQL `WHERE slug = ${arg}`
 * → silent miss when caller passes uppercase. BL #036 fixed `upsertChunks`;
 * this audit + fix covers the remaining 25+ functions across both engines.
 *
 * Two layers:
 *   1. Source-level guardrail — regex confirms each listed function body
 *      contains validateSlug normalization. Catches future drift if a vendor
 *      refactor inadvertently drops the call.
 *   2. Behavioral test — PGLiteEngine roundtrip with uppercase slugs verifies
 *      end-to-end that case-insensitive lookup works for the HIGH-risk paths.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { PageInput } from '../src/core/types.ts';

// ─────────────────────────────────────────────────────────────────
// Source-level guardrail
// ─────────────────────────────────────────────────────────────────

const PG_SRC = readFileSync(
  join(import.meta.dir, '..', 'src', 'core', 'postgres-engine.ts'),
  'utf-8',
);
const PL_SRC = readFileSync(
  join(import.meta.dir, '..', 'src', 'core', 'pglite-engine.ts'),
  'utf-8',
);

/** Function name → list of arg names that MUST be normalized in the body. */
const EXPECTED_NORMALIZE: Record<string, string[]> = {
  // Single-arg slug
  getPage: ['slug'],
  putPage: ['slug'],
  deletePage: ['slug'],
  softDeletePage: ['slug'],
  restorePage: ['slug'],
  upsertChunks: ['slug'],
  getChunks: ['slug'],
  deleteChunks: ['slug'],
  getLinks: ['slug'],
  getBacklinks: ['slug'],
  traverseGraph: ['slug'],
  traversePaths: ['slug'],
  addTag: ['slug'],
  removeTag: ['slug'],
  getTags: ['slug'],
  addTimelineEntry: ['slug'],
  getTimeline: ['slug'],
  putRawData: ['slug'],
  getRawData: ['slug'],
  createVersion: ['slug'],
  getVersions: ['slug'],
  revertToVersion: ['slug'],
  getChunksWithEmbeddings: ['slug'],
  // Special arg names
  resolveSlugs: ['partial'],
  // Multi-arg
  addLink: ['from', 'to', 'originSlug'],
  removeLink: ['from', 'to'],
  updateSlug: ['oldSlug', 'newSlug'],
  // Array / batch — verify .map(validateSlug) idiom
  addLinksBatch: ['from_slug', 'to_slug'],
  addTimelineEntriesBatch: ['slug'],
  getBacklinkCounts: ['slugs'],
};

/** Extract the body of `async funcName(...) { ... }` by counting braces. */
function extractFnBody(src: string, name: string): string | null {
  const sigPattern = new RegExp(`\\n  async ${name}\\(`);
  const m = sigPattern.exec(src);
  if (!m) return null;
  // Walk until matching `{` for body open.
  let i = m.index + m[0].length;
  let depth = 1; // one `(` already consumed
  while (i < src.length && depth > 0) {
    const c = src[i++];
    if (c === '(') depth++;
    else if (c === ')') depth--;
  }
  // Body open marker = ` {\n` after return type — distinguishes from inline
  // object types like `Promise<{ slug: string } | null>`.
  const bodyOpenMatch = / \{\n/.exec(src.slice(i));
  if (!bodyOpenMatch) return null;
  const braceStart = i + bodyOpenMatch.index + 1; // points at `{`
  // Walk braces (template-literal `${…}` is balanced internally).
  let bDepth = 1;
  let j = braceStart + 1;
  while (j < src.length && bDepth > 0) {
    const c = src[j++];
    if (c === '{') bDepth++;
    else if (c === '}') bDepth--;
  }
  return src.slice(braceStart, j);
}

function describeEngineAudit(label: 'postgres-engine.ts' | 'pglite-engine.ts', src: string) {
  describe(`${label} — slug normalization guardrail`, () => {
    for (const [fn, args] of Object.entries(EXPECTED_NORMALIZE)) {
      // PGLite: skip postgres-only `addCodeEdges` etc. — these don't take slugs.
      // All EXPECTED_NORMALIZE entries exist in both engines.
      test(`${fn} normalizes its slug arg(s)`, () => {
        const body = extractFnBody(src, fn);
        expect(body).not.toBeNull();
        if (!body) return; // type narrow

        for (const arg of args) {
          // Acceptable patterns:
          //   `${arg} = validateSlug(${arg});`  (single-arg + multi-arg)
          //   `validateSlug(l.${arg})` or `validateSlug(e.${arg})` or
          //   `validateSlug(s)` inside a `.map(s => …)` block (array forms)
          //   `slugs = slugs.map(s => validateSlug(s))` (special)
          const direct = new RegExp(`${arg}\\s*=\\s*validateSlug\\(${arg}\\)`);
          const inMap = new RegExp(
            `validateSlug\\(\\s*[a-z]\\.${arg}\\s*\\)|${arg}\\s*=\\s*${arg}\\.map\\([^)]*validateSlug`
          );
          const ok = direct.test(body) || inMap.test(body);
          if (!ok) {
            // Helpful failure: dump first 600 chars of body
            console.error(`[${label}] ${fn} body head:\n${body.slice(0, 600)}`);
          }
          expect(ok).toBe(true);
        }
      });
    }
  });
}

describeEngineAudit('postgres-engine.ts', PG_SRC);
describeEngineAudit('pglite-engine.ts', PL_SRC);

// ─────────────────────────────────────────────────────────────────
// Behavioral parameterized test (PGLite, in-memory)
// ─────────────────────────────────────────────────────────────────

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

async function truncateAll() {
  const tables = [
    'content_chunks', 'links', 'tags', 'raw_data',
    'timeline_entries', 'page_versions', 'ingest_log', 'pages',
  ];
  for (const t of tables) {
    await (engine as any).db.exec(`DELETE FROM ${t}`);
  }
}

const samplePage: PageInput = {
  type: 'concept',
  title: 'Sample',
  compiled_truth: 'body',
  timeline: '',
};

describe('PGLiteEngine: case-insensitive behavior (BL #037)', () => {
  beforeEach(truncateAll);

  test('putPage(UPPER) + getPage(lower) round-trip', async () => {
    await engine.putPage('UPPER/SLUG', samplePage);
    const fetched = await engine.getPage('upper/slug');
    expect(fetched).not.toBeNull();
    expect(fetched!.slug).toBe('upper/slug');
  });

  test('putPage(lower) + getPage(UPPER) finds it (BL #037 fix)', async () => {
    await engine.putPage('lower/slug', samplePage);
    const fetched = await engine.getPage('LOWER/SLUG');
    expect(fetched).not.toBeNull();
    expect(fetched!.slug).toBe('lower/slug');
  });

  test('deletePage(UPPER) removes lowercase-stored page', async () => {
    await engine.putPage('to/delete', samplePage);
    await engine.deletePage('TO/DELETE');
    expect(await engine.getPage('to/delete')).toBeNull();
  });

  test('softDeletePage(UPPER) soft-deletes lowercase-stored page', async () => {
    await engine.putPage('to/soft-delete', samplePage);
    const result = await engine.softDeletePage('TO/SOFT-DELETE');
    expect(result).not.toBeNull();
    expect(result!.slug).toBe('to/soft-delete');
  });

  test('restorePage(UPPER) restores soft-deleted page', async () => {
    await engine.putPage('to/restore', samplePage);
    await engine.softDeletePage('to/restore');
    const restored = await engine.restorePage('TO/RESTORE');
    expect(restored).toBe(true);
  });

  test('addLink(UPPER, UPPER) + getLinks(lower) returns the link', async () => {
    await engine.putPage('a/from', samplePage);
    await engine.putPage('b/to', samplePage);
    await engine.addLink('A/FROM', 'B/TO', 'ctx', 'about');
    const links = await engine.getLinks('a/from');
    expect(links.length).toBe(1);
    expect(links[0].link_type).toBe('about');
  });

  test('removeLink(UPPER) removes link added with lowercase', async () => {
    await engine.putPage('a/from', samplePage);
    await engine.putPage('b/to', samplePage);
    await engine.addLink('a/from', 'b/to', 'ctx', 'about');
    await engine.removeLink('A/FROM', 'B/TO', 'about');
    const links = await engine.getLinks('a/from');
    expect(links.length).toBe(0);
  });

  test('addLinksBatch normalizes from/to/origin slugs', async () => {
    await engine.putPage('p/one', samplePage);
    await engine.putPage('p/two', samplePage);
    const inserted = await engine.addLinksBatch([
      { from_slug: 'P/ONE', to_slug: 'P/TWO', link_type: 'about', context: '' },
    ]);
    expect(inserted).toBe(1);
    const links = await engine.getLinks('p/one');
    expect(links.length).toBe(1);
  });

  test('addTag(UPPER) + getTags(lower) returns tag', async () => {
    await engine.putPage('tag/page', samplePage);
    await engine.addTag('TAG/PAGE', 'mytag');
    const tags = await engine.getTags('tag/page');
    expect(tags).toContain('mytag');
  });

  test('removeTag(UPPER) removes tag added with lowercase', async () => {
    await engine.putPage('tag/page', samplePage);
    await engine.addTag('tag/page', 'mytag');
    await engine.removeTag('TAG/PAGE', 'mytag');
    const tags = await engine.getTags('tag/page');
    expect(tags).not.toContain('mytag');
  });

  test('addTimelineEntry(UPPER) + getTimeline(lower) returns entry', async () => {
    await engine.putPage('timeline/page', samplePage);
    await engine.addTimelineEntry('TIMELINE/PAGE', {
      date: '2026-01-01',
      source: 'src',
      summary: 'sum',
      detail: 'detail',
    });
    const entries = await engine.getTimeline('timeline/page');
    expect(entries.length).toBe(1);
    expect(entries[0].summary).toBe('sum');
  });

  test('putRawData(UPPER) + getRawData(lower) returns data', async () => {
    await engine.putPage('raw/page', samplePage);
    await engine.putRawData('RAW/PAGE', 'src1', { k: 'v' });
    const rows = await engine.getRawData('raw/page');
    expect(rows.length).toBe(1);
  });

  test('traverseGraph(UPPER) finds graph from lowercase node', async () => {
    await engine.putPage('hub', samplePage);
    await engine.putPage('spoke', samplePage);
    await engine.addLink('hub', 'spoke', 'ctx', 'about');
    const nodes = await engine.traverseGraph('HUB', 2);
    expect(nodes.length).toBeGreaterThanOrEqual(1);
  });

  test('createVersion + getVersions case-insensitive', async () => {
    await engine.putPage('v/page', samplePage);
    await engine.createVersion('V/PAGE');
    const versions = await engine.getVersions('v/page');
    expect(versions.length).toBe(1);
  });

  test('updateSlug normalizes both old and new args', async () => {
    await engine.putPage('old/name', samplePage);
    await engine.updateSlug('OLD/NAME', 'NEW/NAME');
    expect(await engine.getPage('old/name')).toBeNull();
    expect(await engine.getPage('new/name')).not.toBeNull();
  });

  test('upsertChunks(UPPER) — BL #036 mirror in PGLite', async () => {
    await engine.putPage('chunks/page', samplePage);
    await engine.upsertChunks('CHUNKS/PAGE', [
      { chunk_index: 0, chunk_text: 'hello', chunk_source: 'compiled_truth' },
    ]);
    const chunks = await engine.getChunks('chunks/page');
    expect(chunks.length).toBe(1);
    expect(chunks[0].chunk_text).toBe('hello');
  });

  test('getBacklinkCounts normalizes input slugs', async () => {
    await engine.putPage('a', samplePage);
    await engine.putPage('b', samplePage);
    await engine.addLink('b', 'a', 'ctx', 'about');
    const counts = await engine.getBacklinkCounts(['A', 'B']);
    // After BL #037 normalize: counts keyed by lowercase
    expect(counts.get('a')).toBe(1);
    expect(counts.get('b')).toBe(0);
  });
});
