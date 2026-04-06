# Auto Entity Extraction — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add automatic entity and relationship extraction to the Veles ingestion pipeline using a local Ollama chat model, with deduplication, auto-tagging, and enhanced graph-based retrieval.

**Architecture:** During ingestion, text is split into overlapping windows and sent to Ollama's chat API (mistral model) to extract entities and triples. These are stored as `:Entity` nodes in Neo4j, deduplicated by `(name, type)`, linked to resources via `:MENTIONS`, and inter-linked via `:RELATES_TO`. Entity names are auto-created as `:Tag` nodes. The hybrid search's graph traversal stage is extended to traverse entity connections.

**Tech Stack:** TypeScript ESM, Ollama `/api/chat` (native fetch), Neo4j 5.x, Zod validation, Vitest

**Spec:** `docs/specs/2026-04-06-auto-entity-extraction-design.md`

---

## File Map

| File | Status | Responsibility |
|------|--------|----------------|
| `src/config.ts` | Modify | Add `extraction.model` config |
| `src/core/extraction.ts` | Create | Ollama chat call, windowed extraction, Zod validation |
| `src/models/entity.ts` | Create | `storeExtractionResult()`, `deleteEntityMentions()` |
| `src/core/ingestion.ts` | Modify | Parallel extraction alongside embedding, auto-tags, updated return type |
| `src/core/retrieval.ts` | Modify | Entity-based graph traversal stages 3b and 3c |
| `src/core/neo4j.ts` | Modify | Entity indexes and constraints in `initializeIndexes()` |
| `src/mcp/tools/add.ts` | Modify | Show entity counts in output |
| `src/mcp/tools/edit.ts` | Modify | Re-extract entities on content change |
| `src/mcp/tools/get.ts` | Modify | Show entities and entity relationships |
| `src/mcp/tools/extract.ts` | Create | Manual extraction/re-extraction tool |
| `src/mcp/tools/stats.ts` | Modify | Include entity count in stats |
| `src/mcp/server.ts` | Modify | Register `veles_extract` tool |
| `scripts/reextract.ts` | Create | Batch re-extraction CLI script |
| `package.json` | Modify | Add `reextract` script |
| `tests/extraction.test.ts` | Create | Tests for extraction module |
| `tests/entity.test.ts` | Create | Tests for entity model |
| `tests/config.test.ts` | Modify | Test new extraction config |

---

### Task 1: Config — Add extraction model setting

**Files:**
- Modify: `src/config.ts`
- Modify: `tests/config.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `tests/config.test.ts`:

```typescript
it("has default extraction config", () => {
  expect(config.extraction.model).toBe("mistral");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- tests/config.test.ts`
Expected: FAIL — `Property 'extraction' does not exist`

- [ ] **Step 3: Write minimal implementation**

In `src/config.ts`, add inside the config object, after the `chunking` block:

```typescript
extraction: {
  model: process.env.OLLAMA_EXTRACTION_MODEL || "mistral",
},
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- tests/config.test.ts`
Expected: All tests PASS

- [ ] **Step 5: Commit**

```bash
git add src/config.ts tests/config.test.ts
git commit -m "feat: add extraction model config"
```

---

### Task 2: Neo4j schema — Add Entity indexes and constraints

**Files:**
- Modify: `src/core/neo4j.ts:89-141`

- [ ] **Step 1: Add Entity indexes to `initializeIndexes()`**

In `src/core/neo4j.ts`, add inside `initializeIndexes()` after the `collection_name_unique` constraint block (after line 138):

```typescript
// Unique constraint on Entity name+type
await session.run(`
  CREATE CONSTRAINT entity_name_type_unique IF NOT EXISTS
  FOR (e:Entity) REQUIRE (e.name, e.type) IS UNIQUE
`);

// Index on Entity name for fast lookup
await session.run(`
  CREATE INDEX entity_name IF NOT EXISTS
  FOR (e:Entity) ON (e.name)
`);

// Full-text index on Entity names
await session.run(`
  CREATE FULLTEXT INDEX entity_search IF NOT EXISTS
  FOR (e:Entity) ON EACH [e.name]
`);
```

- [ ] **Step 2: Verify TypeScript compiles**

Run: `npm run build`
Expected: No errors

- [ ] **Step 3: Commit**

```bash
git add src/core/neo4j.ts
git commit -m "feat: add Entity indexes and constraints to Neo4j schema"
```

---

### Task 3: Extraction module — Ollama chat call with windowed extraction

**Files:**
- Create: `src/core/extraction.ts`
- Create: `tests/extraction.test.ts`

- [ ] **Step 1: Write the failing tests**

Create `tests/extraction.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ExtractionResult } from "../src/core/extraction.js";

// Mock global fetch before importing the module
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

// Import after mocking
const { extractEntities, splitIntoWindows } = await import("../src/core/extraction.js");

describe("extraction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("splitIntoWindows", () => {
    it("returns single window for short text", () => {
      const windows = splitIntoWindows("short text", 3000, 500);
      expect(windows).toEqual(["short text"]);
    });

    it("splits long text into overlapping windows", () => {
      const text = "A".repeat(7000);
      const windows = splitIntoWindows(text, 3000, 500);
      expect(windows.length).toBe(3);
      // First window: 0-3000
      expect(windows[0].length).toBe(3000);
      // Second window starts at 2500 (3000 - 500 overlap)
      expect(windows[1].length).toBe(3000);
      // Third window covers remainder
      expect(windows[2].length).toBe(2000);
    });

    it("handles text exactly at window size", () => {
      const text = "B".repeat(3000);
      const windows = splitIntoWindows(text, 3000, 500);
      expect(windows).toEqual([text]);
    });
  });

  describe("extractEntities", () => {
    it("returns entities and triples from valid LLM response", async () => {
      const llmResponse = {
        entities: [
          { name: "typescript", type: "technology" },
          { name: "veles", type: "project" },
        ],
        triples: [
          { subject: "veles", relation: "written_in", object: "typescript" },
        ],
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { content: JSON.stringify(llmResponse) },
        }),
      });

      const result = await extractEntities("Veles is written in TypeScript");

      expect(result.entities).toHaveLength(2);
      expect(result.entities[0]).toEqual({ name: "typescript", type: "technology" });
      expect(result.entities[1]).toEqual({ name: "veles", type: "project" });
      expect(result.triples).toHaveLength(1);
      expect(result.triples[0]).toEqual({
        subject: { name: "veles", type: "project" },
        relation: "written_in",
        object: { name: "typescript", type: "technology" },
      });
    });

    it("normalizes entity names to lowercase", async () => {
      const llmResponse = {
        entities: [
          { name: "TypeScript", type: "technology" },
        ],
        triples: [],
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { content: JSON.stringify(llmResponse) },
        }),
      });

      const result = await extractEntities("TypeScript is great");
      expect(result.entities[0].name).toBe("typescript");
    });

    it("filters out single-character entity names", async () => {
      const llmResponse = {
        entities: [
          { name: "a", type: "concept" },
          { name: "typescript", type: "technology" },
        ],
        triples: [],
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { content: JSON.stringify(llmResponse) },
        }),
      });

      const result = await extractEntities("some text");
      expect(result.entities).toHaveLength(1);
      expect(result.entities[0].name).toBe("typescript");
    });

    it("deduplicates entities by name+type", async () => {
      const llmResponse = {
        entities: [
          { name: "typescript", type: "technology" },
          { name: "typescript", type: "technology" },
        ],
        triples: [],
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { content: JSON.stringify(llmResponse) },
        }),
      });

      const result = await extractEntities("some text");
      expect(result.entities).toHaveLength(1);
    });

    it("returns empty result on fetch error", async () => {
      mockFetch.mockRejectedValueOnce(new Error("connection refused"));

      const result = await extractEntities("some text");
      expect(result.entities).toEqual([]);
      expect(result.triples).toEqual([]);
    });

    it("returns empty result on invalid JSON from LLM", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          message: { content: "not valid json {{{" },
        }),
      });

      const result = await extractEntities("some text");
      expect(result.entities).toEqual([]);
      expect(result.triples).toEqual([]);
    });

    it("merges results from multiple windows for long text", async () => {
      // First window returns typescript
      const response1 = {
        entities: [{ name: "typescript", type: "technology" }],
        triples: [],
      };
      // Second window returns neo4j
      const response2 = {
        entities: [{ name: "neo4j", type: "technology" }],
        triples: [],
      };

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ message: { content: JSON.stringify(response1) } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ message: { content: JSON.stringify(response2) } }),
        });

      // Text long enough to require 2 windows
      const longText = "TypeScript ".repeat(400) + "Neo4j ".repeat(400);
      const result = await extractEntities(longText);

      expect(result.entities).toHaveLength(2);
      const names = result.entities.map((e) => e.name);
      expect(names).toContain("typescript");
      expect(names).toContain("neo4j");
    });
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- tests/extraction.test.ts`
Expected: FAIL — module `../src/core/extraction.js` not found

- [ ] **Step 3: Implement the extraction module**

Create `src/core/extraction.ts`:

```typescript
import { z } from "zod";
import { config } from "../config.js";

const ENTITY_TYPES = ["technology", "person", "project", "concept", "organization"] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export interface ExtractedEntity {
  name: string;
  type: EntityType;
}

export interface ExtractedTriple {
  subject: ExtractedEntity;
  relation: string;
  object: ExtractedEntity;
}

export interface ExtractionResult {
  entities: ExtractedEntity[];
  triples: ExtractedTriple[];
}

const WINDOW_SIZE = 3000;
const WINDOW_OVERLAP = 500;

const SYSTEM_PROMPT = `You extract entities and relationships from text.

Entity types: technology, person, project, concept, organization

Output JSON:
{
  "entities": [{ "name": "...", "type": "..." }],
  "triples": [{ "subject": "entity name", "relation": "relation_type", "object": "entity name" }]
}

Rules:
- Extract only clearly stated facts, not inferences
- Use lowercase names
- Keep relation names short snake_case: uses, depends_on, part_of, created_by, written_in, migrated_from, etc.
- Subject and object in triples must appear in the entities list by name
- Maximum 15 entities per extraction
- If no entities found, return empty arrays`;

const entitySchema = z.object({
  name: z.string(),
  type: z.enum(ENTITY_TYPES).catch("concept"),
});

const responseSchema = z.object({
  entities: z.array(entitySchema).default([]),
  triples: z
    .array(
      z.object({
        subject: z.string(),
        relation: z.string(),
        object: z.string(),
      }),
    )
    .default([]),
});

const EMPTY_RESULT: ExtractionResult = { entities: [], triples: [] };

export function splitIntoWindows(
  text: string,
  windowSize: number = WINDOW_SIZE,
  overlap: number = WINDOW_OVERLAP,
): string[] {
  if (text.length <= windowSize) return [text];

  const windows: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = Math.min(start + windowSize, text.length);
    windows.push(text.slice(start, end));
    if (end === text.length) break;
    start += windowSize - overlap;
  }
  return windows;
}

async function extractFromWindow(text: string): Promise<ExtractionResult> {
  const response = await fetch(`${config.ollama.baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.extraction.model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: text },
      ],
      format: "json",
      stream: false,
    }),
  });

  if (!response.ok) {
    return EMPTY_RESULT;
  }

  const data = (await response.json()) as { message: { content: string } };
  const parsed = JSON.parse(data.message.content);
  const validated = responseSchema.parse(parsed);

  // Normalize and filter entities
  const entityMap = new Map<string, ExtractedEntity>();
  for (const raw of validated.entities) {
    const name = raw.name.toLowerCase().trim();
    if (name.length <= 1) continue;
    const key = `${name}:${raw.type}`;
    if (!entityMap.has(key)) {
      entityMap.set(key, { name, type: raw.type as EntityType });
    }
  }

  const entities = [...entityMap.values()];

  // Resolve triples — match subject/object to entity objects by name
  const entityByName = new Map<string, ExtractedEntity>();
  for (const e of entities) {
    entityByName.set(e.name, e);
  }

  const triples: ExtractedTriple[] = [];
  for (const raw of validated.triples) {
    const subjectName = raw.subject.toLowerCase().trim();
    const objectName = raw.object.toLowerCase().trim();
    const subject = entityByName.get(subjectName);
    const object = entityByName.get(objectName);
    if (subject && object) {
      triples.push({
        subject,
        relation: raw.relation.toLowerCase().trim().replace(/\s+/g, "_"),
        object,
      });
    }
  }

  return { entities, triples };
}

function mergeResults(results: ExtractionResult[]): ExtractionResult {
  const entityMap = new Map<string, ExtractedEntity>();
  const tripleSet = new Set<string>();
  const triples: ExtractedTriple[] = [];

  for (const result of results) {
    for (const entity of result.entities) {
      const key = `${entity.name}:${entity.type}`;
      if (!entityMap.has(key)) {
        entityMap.set(key, entity);
      }
    }

    for (const triple of result.triples) {
      const key = `${triple.subject.name}:${triple.relation}:${triple.object.name}`;
      if (!tripleSet.has(key)) {
        tripleSet.add(key);
        triples.push(triple);
      }
    }
  }

  return {
    entities: [...entityMap.values()],
    triples,
  };
}

export async function extractEntities(text: string): Promise<ExtractionResult> {
  try {
    const windows = splitIntoWindows(text);

    if (windows.length === 1) {
      return await extractFromWindow(windows[0]);
    }

    const results = await Promise.all(windows.map(extractFromWindow));
    return mergeResults(results);
  } catch {
    return EMPTY_RESULT;
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- tests/extraction.test.ts`
Expected: All tests PASS

- [ ] **Step 5: Verify full build**

Run: `npm run build`
Expected: No errors

- [ ] **Step 6: Commit**

```bash
git add src/core/extraction.ts tests/extraction.test.ts
git commit -m "feat: add entity extraction module with windowed Ollama chat"
```

---

### Task 4: Entity model — Store extraction results in Neo4j

**Files:**
- Create: `src/models/entity.ts`
- Create: `tests/entity.test.ts`

- [ ] **Step 1: Write the failing tests**

Create `tests/entity.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ExtractionResult } from "../src/core/extraction.js";

// Mock neo4j session
const mockRun = vi.fn().mockResolvedValue({ records: [] });
const mockClose = vi.fn();
const mockSession = { run: mockRun, close: mockClose };

vi.mock("../src/core/neo4j.js", () => ({
  getSession: () => mockSession,
}));

const { storeExtractionResult, deleteEntityMentions } = await import(
  "../src/models/entity.js"
);

describe("entity model", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRun.mockResolvedValue({ records: [] });
  });

  describe("storeExtractionResult", () => {
    it("stores entities with MERGE and creates MENTIONS edges", async () => {
      const result: ExtractionResult = {
        entities: [
          { name: "typescript", type: "technology" },
          { name: "veles", type: "project" },
        ],
        triples: [],
      };

      const autoTags = await storeExtractionResult("res-1", result, mockSession);

      // Should call run for: entities MERGE, MENTIONS, auto-tags
      expect(mockRun).toHaveBeenCalled();
      // Verify MERGE query contains entity_name_type dedup
      const calls = mockRun.mock.calls.map((c) => c[0] as string);
      const entityCall = calls.find((q) => q.includes("MERGE") && q.includes("Entity"));
      expect(entityCall).toBeDefined();
      expect(autoTags).toEqual(["typescript", "veles"]);
    });

    it("stores triples as RELATES_TO edges with type property", async () => {
      const result: ExtractionResult = {
        entities: [
          { name: "veles", type: "project" },
          { name: "typescript", type: "technology" },
        ],
        triples: [
          {
            subject: { name: "veles", type: "project" },
            relation: "written_in",
            object: { name: "typescript", type: "technology" },
          },
        ],
      };

      await storeExtractionResult("res-1", result, mockSession);

      const calls = mockRun.mock.calls.map((c) => c[0] as string);
      const tripleCall = calls.find((q) => q.includes("RELATES_TO"));
      expect(tripleCall).toBeDefined();
      expect(tripleCall).toContain("type:");
    });

    it("returns empty array for empty extraction result", async () => {
      const result: ExtractionResult = { entities: [], triples: [] };
      const autoTags = await storeExtractionResult("res-1", result, mockSession);
      expect(autoTags).toEqual([]);
    });
  });

  describe("deleteEntityMentions", () => {
    it("deletes MENTIONS edges but not Entity nodes", async () => {
      await deleteEntityMentions("res-1", mockSession);

      const calls = mockRun.mock.calls.map((c) => c[0] as string);
      expect(calls.some((q) => q.includes("MENTIONS") && q.includes("DELETE"))).toBe(true);
      // Should NOT contain DETACH DELETE on Entity
      expect(calls.some((q) => q.includes("DETACH DELETE") && q.includes("Entity"))).toBe(false);
    });
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- tests/entity.test.ts`
Expected: FAIL — module `../src/models/entity.js` not found

- [ ] **Step 3: Implement the entity model**

Create `src/models/entity.ts`:

```typescript
import { v4 as uuidv4 } from "uuid";
import type { Session } from "neo4j-driver";
import type { ExtractionResult } from "../core/extraction.js";

export async function storeExtractionResult(
  resourceId: string,
  result: ExtractionResult,
  session: Session,
): Promise<string[]> {
  if (result.entities.length === 0) return [];

  const now = new Date().toISOString();
  const autoTagNames: string[] = [];

  // 1. MERGE entities and create MENTIONS edges
  for (const entity of result.entities) {
    await session.run(
      `
      MERGE (e:Entity {name: $name, type: $type})
      ON CREATE SET e.id = $id, e.created_at = $now
      WITH e
      MATCH (r:Resource {id: $resourceId})
      MERGE (r)-[:MENTIONS]->(e)
      `,
      {
        name: entity.name,
        type: entity.type,
        id: uuidv4(),
        now,
        resourceId,
      },
    );
    autoTagNames.push(entity.name);
  }

  // 2. Store triples as RELATES_TO edges between entities
  for (const triple of result.triples) {
    await session.run(
      `
      MATCH (s:Entity {name: $subjectName, type: $subjectType})
      MATCH (o:Entity {name: $objectName, type: $objectType})
      MERGE (s)-[r:RELATES_TO {type: $relationType}]->(o)
      ON CREATE SET r.created_at = $now
      `,
      {
        subjectName: triple.subject.name,
        subjectType: triple.subject.type,
        objectName: triple.object.name,
        objectType: triple.object.type,
        relationType: triple.relation,
        now,
      },
    );
  }

  // 3. Auto-tag: create Tag nodes and TAGGED_WITH edges for entity names
  for (const entity of result.entities) {
    await session.run(
      `
      MERGE (t:Tag {name: $tagName})
      ON CREATE SET t.id = $tagId, t.created_at = $now
      WITH t
      MATCH (r:Resource {id: $resourceId})
      MERGE (r)-[:TAGGED_WITH]->(t)
      `,
      {
        tagName: entity.name,
        tagId: uuidv4(),
        now,
        resourceId,
      },
    );
  }

  return autoTagNames;
}

export async function deleteEntityMentions(
  resourceId: string,
  session: Session,
): Promise<number> {
  const result = await session.run(
    `
    MATCH (r:Resource {id: $resourceId})-[m:MENTIONS]->()
    DELETE m
    RETURN count(m) AS deleted
    `,
    { resourceId },
  );
  const deleted = result.records[0]?.get("deleted");
  if (!deleted) return 0;
  return typeof deleted === "number" ? deleted : deleted.toNumber();
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- tests/entity.test.ts`
Expected: All tests PASS

- [ ] **Step 5: Verify full build**

Run: `npm run build`
Expected: No errors

- [ ] **Step 6: Commit**

```bash
git add src/models/entity.ts tests/entity.test.ts
git commit -m "feat: add entity model with storeExtractionResult and deleteEntityMentions"
```

---

### Task 5: Ingestion pipeline — Parallel extraction alongside embedding

**Files:**
- Modify: `src/core/ingestion.ts`

- [ ] **Step 1: Update `IngestResult` interface**

In `src/core/ingestion.ts`, change the `IngestResult` interface (lines 18-22):

```typescript
export interface IngestResult {
  resourceId: string;
  chunkCount: number;
  tags: string[];
  entityCount: number;
  tripleCount: number;
  autoTags: string[];
}
```

- [ ] **Step 2: Add imports**

Add at the top of `src/core/ingestion.ts`, after existing imports:

```typescript
import { extractEntities } from "./extraction.js";
import { storeExtractionResult } from "../models/entity.js";
```

- [ ] **Step 3: Modify `ingestResource()` to run extraction in parallel**

Replace the embedding call (line 39) and the section up to chunk storage with parallel execution. Change line 39 from:

```typescript
  // Generate embeddings for all chunks
  const embeddings = await embedTexts(chunks);
```

to:

```typescript
  // Generate embeddings and extract entities in parallel
  const [embeddings, extractionResult] = await Promise.all([
    embedTexts(chunks),
    extractEntities(options.content),
  ]);
```

- [ ] **Step 4: Add entity storage after tag creation**

After the tags loop (after line 125), before the collection block, add:

```typescript
    // Store extracted entities, relationships, and auto-tags
    const autoTags = await storeExtractionResult(resourceId, extractionResult, session);
```

- [ ] **Step 5: Update the return statement**

Change the return (around line 147) from:

```typescript
    return {
      resourceId,
      chunkCount: chunks.length,
      tags,
    };
```

to:

```typescript
    return {
      resourceId,
      chunkCount: chunks.length,
      tags: [...new Set([...tags, ...autoTags])],
      entityCount: extractionResult.entities.length,
      tripleCount: extractionResult.triples.length,
      autoTags,
    };
```

- [ ] **Step 6: Verify full build**

Run: `npm run build`
Expected: No errors (some downstream files that use `IngestResult` may need updating — proceed to next tasks)

- [ ] **Step 7: Commit**

```bash
git add src/core/ingestion.ts
git commit -m "feat: add parallel entity extraction to ingestion pipeline"
```

---

### Task 6: Add tool — Show entity counts in output

**Files:**
- Modify: `src/mcp/tools/add.ts`

- [ ] **Step 1: Update response output**

In `src/mcp/tools/add.ts`, replace the `lines` array (lines 89-95) with:

```typescript
      const lines = [
        `Resource ingested successfully.`,
        `  Resource ID: ${result.resourceId}`,
        `  Title: ${resolvedTitle}`,
        `  Chunks: ${result.chunkCount}`,
        `  Tags: ${formatTagsWithTickets(result.tags)}${result.autoTags.length > 0 ? ` (${result.autoTags.length} auto-extracted)` : ""}`,
        `  Entities: ${result.entityCount} extracted`,
        `  Relationships: ${result.tripleCount} extracted`,
      ];
```

- [ ] **Step 2: Verify full build**

Run: `npm run build`
Expected: No errors

- [ ] **Step 3: Commit**

```bash
git add src/mcp/tools/add.ts
git commit -m "feat: show entity and relationship counts in veles_add output"
```

---

### Task 7: Edit tool — Re-extract entities on content change

**Files:**
- Modify: `src/mcp/tools/edit.ts`

- [ ] **Step 1: Add imports**

Add at the top of `src/mcp/tools/edit.ts`, after existing imports:

```typescript
import { extractEntities } from "../../core/extraction.js";
import { storeExtractionResult, deleteEntityMentions } from "../../models/entity.js";
```

- [ ] **Step 2: Add entity re-extraction when content changes**

In the `if (content)` block (starting at line 62), after the chunk deletion line `await deleteChunksForResource(id);`, add:

```typescript
        // Delete old entity mentions
        const mentionSession = getSession();
        try {
          await deleteEntityMentions(id, mentionSession);
        } finally {
          await mentionSession.close();
        }
```

Then, change the sequential embedding to run in parallel with extraction. Replace:

```typescript
        // Split new content into chunks
        const chunks = await splitter.splitText(content);

        // Generate embeddings for all chunks
        const embeddings = await embedTexts(chunks);
```

with:

```typescript
        // Split new content into chunks
        const chunks = await splitter.splitText(content);

        // Generate embeddings and extract entities in parallel
        const [embeddings, extractionResult] = await Promise.all([
          embedTexts(chunks),
          extractEntities(content),
        ]);
```

- [ ] **Step 3: Store extracted entities after chunk creation**

After the chunk NEXT relationship block (after line 114 in original), inside the existing `try` block for the session, add:

```typescript
          // Store extracted entities and auto-tags
          await storeExtractionResult(id, extractionResult, session);
```

- [ ] **Step 4: Add entity info to changes output**

In the changes reporting section, after the ticket detection block, add:

```typescript
        if (extractionResult.entities.length > 0) {
          changes.push(`entities: ${extractionResult.entities.length} extracted`);
        }
```

- [ ] **Step 5: Verify full build**

Run: `npm run build`
Expected: No errors

- [ ] **Step 6: Commit**

```bash
git add src/mcp/tools/edit.ts
git commit -m "feat: re-extract entities on content edit"
```

---

### Task 8: Get tool — Show entities in resource details

**Files:**
- Modify: `src/mcp/tools/get.ts`

- [ ] **Step 1: Add entity query**

In `src/mcp/tools/get.ts`, after the `const chunks = await getChunksForResource(resource.id);` line, add:

```typescript
      // Fetch entities and their relationships
      const { getSession } = await import("../../core/neo4j.js");
      const entitySession = getSession();
      let entityLines: string[] = [];
      try {
        const entityResult = await entitySession.run(
          `
          MATCH (r:Resource {id: $id})-[:MENTIONS]->(e:Entity)
          RETURN e.name AS name, e.type AS type
          ORDER BY e.type, e.name
          `,
          { id: resource.id },
        );

        if (entityResult.records.length > 0) {
          const entities = entityResult.records.map(
            (rec) => `${rec.get("name")} (${rec.get("type")})`,
          );
          entityLines.push(`Entities: ${entities.join(", ")}`);
        }

        const relResult = await entitySession.run(
          `
          MATCH (r:Resource {id: $id})-[:MENTIONS]->(e1:Entity)-[rel:RELATES_TO]->(e2:Entity)
          RETURN e1.name AS from, rel.type AS relType, e2.name AS to
          ORDER BY e1.name
          `,
          { id: resource.id },
        );

        if (relResult.records.length > 0) {
          entityLines.push("Entity relationships:");
          for (const rec of relResult.records) {
            entityLines.push(`  ${rec.get("from")} -[${rec.get("relType")}]-> ${rec.get("to")}`);
          }
        }
      } finally {
        await entitySession.close();
      }
```

- [ ] **Step 2: Add entity lines to output**

In the `details` array, after the `Chunks: ${chunks.length}` line, add:

```typescript
        ...entityLines,
```

- [ ] **Step 3: Verify full build**

Run: `npm run build`
Expected: No errors

- [ ] **Step 4: Commit**

```bash
git add src/mcp/tools/get.ts
git commit -m "feat: show entities and relationships in veles_get output"
```

---

### Task 9: Retrieval — Entity-based graph traversal

**Files:**
- Modify: `src/core/retrieval.ts`

- [ ] **Step 1: Add stage 3b — shared entities query**

In `src/core/retrieval.ts`, inside the `if (results.size > 0)` block (after the existing graph traversal query around line 136), add:

```typescript
      // 3b. Entity-based graph traversal — find resources via shared entities
      const entityResults = await session.run(
        `
        UNWIND $ids AS sourceId
        MATCH (source:Resource {id: sourceId})-[:MENTIONS]->(e:Entity)<-[:MENTIONS]-(related:Resource)
        WHERE related.id <> sourceId AND NOT related.id IN $ids
        OPTIONAL MATCH (related)-[:TAGGED_WITH]->(rt:Tag)
        WITH related, count(DISTINCT e) AS sharedEntities, collect(DISTINCT rt.name) AS tags
        RETURN related.id AS resourceId, related.title AS title, related.content AS content,
               toFloat(sharedEntities) / 10.0 AS score, tags, related.source_path AS sourcePath
        ORDER BY sharedEntities DESC
        LIMIT $limit
        `,
        { ids: topIds, limit: Math.max(3, limit - results.size) },
      );

      for (const record of entityResults.records) {
        const id = record.get("resourceId") as string;
        if (!results.has(id)) {
          results.set(id, {
            resourceId: id,
            title: record.get("title") as string,
            content: truncate(record.get("content") as string, 500),
            score: record.get("score") as number,
            tags: record.get("tags") as string[],
            sourcePath: record.get("sourcePath") as string | null,
            matchType: "graph",
          });
        }
      }
```

- [ ] **Step 2: Add stage 3c — entity hops query**

Immediately after the 3b block, add:

```typescript
      // 3c. Entity hops — find resources connected through related entities
      const hopResults = await session.run(
        `
        UNWIND $ids AS sourceId
        MATCH (source:Resource {id: sourceId})-[:MENTIONS]->(e1:Entity)-[:RELATES_TO]-(e2:Entity)<-[:MENTIONS]-(related:Resource)
        WHERE related.id <> sourceId AND NOT related.id IN $ids
        OPTIONAL MATCH (related)-[:TAGGED_WITH]->(rt:Tag)
        WITH related, count(DISTINCT e2) AS hops, collect(DISTINCT rt.name) AS tags
        RETURN related.id AS resourceId, related.title AS title, related.content AS content,
               toFloat(hops) / 15.0 AS score, tags, related.source_path AS sourcePath
        ORDER BY hops DESC
        LIMIT $limit
        `,
        { ids: topIds, limit: Math.max(2, limit - results.size) },
      );

      for (const record of hopResults.records) {
        const id = record.get("resourceId") as string;
        if (!results.has(id)) {
          results.set(id, {
            resourceId: id,
            title: record.get("title") as string,
            content: truncate(record.get("content") as string, 500),
            score: record.get("score") as number,
            tags: record.get("tags") as string[],
            sourcePath: record.get("sourcePath") as string | null,
            matchType: "graph",
          });
        }
      }
```

- [ ] **Step 3: Verify full build**

Run: `npm run build`
Expected: No errors

- [ ] **Step 4: Commit**

```bash
git add src/core/retrieval.ts
git commit -m "feat: add entity-based graph traversal to hybrid search"
```

---

### Task 10: Stats tool — Include entity count

**Files:**
- Modify: `src/mcp/tools/stats.ts`

- [ ] **Step 1: Add entity count to stats query**

In `src/mcp/tools/stats.ts`, modify the counts query (lines 13-22). Replace the query with:

```typescript
        const countsResult = await session.run(`
          OPTIONAL MATCH (r:Resource)
          WITH count(r) AS resources
          OPTIONAL MATCH (c:Chunk)
          WITH resources, count(c) AS chunks
          OPTIONAL MATCH (t:Tag)
          WITH resources, chunks, count(t) AS tags
          OPTIONAL MATCH (col:Collection)
          WITH resources, chunks, tags, count(col) AS collections
          OPTIONAL MATCH (e:Entity)
          RETURN resources, chunks, tags, collections, count(e) AS entities
        `);
```

- [ ] **Step 2: Add entity count to output**

After `const totalCollections = ...` line, add:

```typescript
        const totalEntities = toNumber(counts.get("entities"));
```

In the output lines array, after the `Collections` line, add:

```typescript
          `  Entities:    ${totalEntities}`,
```

- [ ] **Step 3: Verify full build**

Run: `npm run build`
Expected: No errors

- [ ] **Step 4: Commit**

```bash
git add src/mcp/tools/stats.ts
git commit -m "feat: include entity count in veles_stats output"
```

---

### Task 11: Extract tool — Manual extraction/re-extraction

**Files:**
- Create: `src/mcp/tools/extract.ts`
- Modify: `src/mcp/server.ts`

- [ ] **Step 1: Create the extract tool**

Create `src/mcp/tools/extract.ts`:

```typescript
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getResource } from "../../models/resource.js";
import { getSession } from "../../core/neo4j.js";
import { extractEntities } from "../../core/extraction.js";
import { storeExtractionResult, deleteEntityMentions } from "../../models/entity.js";

export function registerExtractTool(server: McpServer) {
  server.tool(
    "veles_extract",
    "Extract or re-extract entities and relationships from a resource using LLM",
    {
      id: z.string().describe("Resource ID to extract entities from"),
      force: z
        .boolean()
        .optional()
        .default(false)
        .describe("Re-extract even if entities already exist (default: false)"),
    },
    async ({ id, force }) => {
      const resource = await getResource(id);

      if (!resource) {
        return {
          content: [
            { type: "text" as const, text: `Resource not found: ${id}` },
          ],
        };
      }

      const session = getSession();
      try {
        // Check if entities already exist
        if (!force) {
          const existing = await session.run(
            `
            MATCH (r:Resource {id: $id})-[:MENTIONS]->(e:Entity)
            RETURN count(e) AS count
            `,
            { id },
          );
          const count = existing.records[0]?.get("count");
          const entityCount = typeof count === "number" ? count : count?.toNumber() || 0;
          if (entityCount > 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Resource already has ${entityCount} entities. Use force: true to re-extract.`,
                },
              ],
            };
          }
        }

        // Delete existing mentions
        const deleted = await deleteEntityMentions(id, session);

        // Extract
        const result = await extractEntities(resource.content);

        if (result.entities.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `No entities extracted from resource: ${resource.title}`,
              },
            ],
          };
        }

        // Store
        const autoTags = await storeExtractionResult(id, result, session);

        const lines = [
          `Extraction complete for: ${resource.title}`,
          `  Entities: ${result.entities.length} (${deleted > 0 ? `replaced ${deleted} previous mentions` : "new"})`,
          `  Relationships: ${result.triples.length}`,
          `  Auto-tags: ${autoTags.join(", ")}`,
          ``,
          `Entities:`,
          ...result.entities.map((e) => `  ${e.name} (${e.type})`),
        ];

        if (result.triples.length > 0) {
          lines.push(``, `Relationships:`);
          for (const t of result.triples) {
            lines.push(`  ${t.subject.name} -[${t.relation}]-> ${t.object.name}`);
          }
        }

        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
        };
      } finally {
        await session.close();
      }
    },
  );
}
```

- [ ] **Step 2: Register in server**

In `src/mcp/server.ts`, add the import after existing tool imports:

```typescript
import { registerExtractTool } from "./tools/extract.js";
```

Add the registration call after `registerRestoreTool(server);`:

```typescript
  registerExtractTool(server);
```

- [ ] **Step 3: Verify full build**

Run: `npm run build`
Expected: No errors

- [ ] **Step 4: Commit**

```bash
git add src/mcp/tools/extract.ts src/mcp/server.ts
git commit -m "feat: add veles_extract tool for manual entity extraction"
```

---

### Task 12: Batch re-extraction script

**Files:**
- Create: `scripts/reextract.ts`
- Modify: `package.json`

- [ ] **Step 1: Create the reextract script**

Create `scripts/reextract.ts`:

```typescript
import dotenv from "dotenv";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

dotenv.config({ path: resolve(__dirname, "../.env") });

import { config } from "../src/config.js";
import { getSession, verifyConnectivity } from "../src/core/neo4j.js";
import { extractEntities } from "../src/core/extraction.js";
import { storeExtractionResult, deleteEntityMentions } from "../src/models/entity.js";

const BATCH_SIZE = 20;

async function reextract(brain?: string, force = false) {
  const targetModel = config.extraction.model;
  console.log(`\nVeles Entity Extraction`);
  console.log(`======================`);
  console.log(`Extraction model: ${targetModel}`);
  console.log(`Brain: ${brain || config.defaultBrain}`);
  console.log(`Force: ${force}\n`);

  // Verify connectivity
  console.log("Verifying Neo4j connectivity...");
  await verifyConnectivity(brain);

  // Verify Ollama chat model
  console.log(`Verifying Ollama chat model (${targetModel})...`);
  try {
    const resp = await fetch(`${config.ollama.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: targetModel,
        messages: [{ role: "user", content: "test" }],
        stream: false,
      }),
    });
    if (!resp.ok) {
      console.error(`Ollama model '${targetModel}' not available. Run: ollama pull ${targetModel}`);
      process.exit(1);
    }
  } catch {
    console.error(`Cannot connect to Ollama at ${config.ollama.baseUrl}`);
    process.exit(1);
  }
  console.log("Ollama OK\n");

  // Count resources needing extraction
  const countSession = getSession(brain);
  let totalToProcess: number;
  try {
    const query = force
      ? `MATCH (r:Resource) RETURN count(r) AS total`
      : `
        MATCH (r:Resource)
        WHERE NOT EXISTS { MATCH (r)-[:MENTIONS]->(:Entity) }
        RETURN count(r) AS total
      `;
    const countResult = await countSession.run(query);
    const total = countResult.records[0].get("total");
    totalToProcess = typeof total === "number" ? total : total.toNumber();
  } finally {
    await countSession.close();
  }

  if (totalToProcess === 0) {
    console.log("All resources already have entities extracted. Use --force to re-extract.");
    return;
  }

  console.log(`Found ${totalToProcess} resource(s) to process.\n`);

  let processed = 0;
  let totalEntities = 0;
  let totalTriples = 0;

  while (processed < totalToProcess) {
    const batchSession = getSession(brain);
    try {
      const query = force
        ? `
          MATCH (r:Resource)
          RETURN r.id AS id, r.title AS title, r.content AS content
          SKIP $skip LIMIT $limit
        `
        : `
          MATCH (r:Resource)
          WHERE NOT EXISTS { MATCH (r)-[:MENTIONS]->(:Entity) }
          RETURN r.id AS id, r.title AS title, r.content AS content
          LIMIT $limit
        `;

      const params = force
        ? { skip: processed, limit: BATCH_SIZE }
        : { limit: BATCH_SIZE };

      const batchResult = await batchSession.run(query, params);
      const resources = batchResult.records.map((r) => ({
        id: r.get("id") as string,
        title: r.get("title") as string,
        content: r.get("content") as string,
      }));

      if (resources.length === 0) break;

      for (const resource of resources) {
        try {
          // Delete existing mentions if force
          if (force) {
            await deleteEntityMentions(resource.id, batchSession);
          }

          // Extract
          const result = await extractEntities(resource.content);

          // Store
          if (result.entities.length > 0) {
            await storeExtractionResult(resource.id, result, batchSession);
          }

          processed++;
          totalEntities += result.entities.length;
          totalTriples += result.triples.length;

          console.log(
            `Extracted ${processed}/${totalToProcess}: ${resource.title} ` +
              `(${result.entities.length} entities, ${result.triples.length} triples)`,
          );
        } catch (err) {
          processed++;
          console.error(`Error processing ${resource.title}: ${err}`);
        }
      }
    } finally {
      await batchSession.close();
    }
  }

  console.log(`\nExtraction complete.`);
  console.log(`  Resources processed: ${processed}`);
  console.log(`  Total entities: ${totalEntities}`);
  console.log(`  Total triples: ${totalTriples}`);
}

// Parse args
const brainArg = process.argv.find((a) => a.startsWith("--brain="));
const brain = brainArg ? brainArg.split("=")[1] : undefined;
const force = process.argv.includes("--force");

reextract(brain, force)
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Extraction failed:", err);
    process.exit(1);
  });
```

- [ ] **Step 2: Add script to package.json**

In `package.json`, add to the `"scripts"` object after the `"restore"` entry:

```json
"reextract": "tsx scripts/reextract.ts",
```

- [ ] **Step 3: Verify full build**

Run: `npm run build`
Expected: No errors

- [ ] **Step 4: Commit**

```bash
git add scripts/reextract.ts package.json
git commit -m "feat: add batch re-extraction script"
```

---

### Task 13: Integration verification

- [ ] **Step 1: Run all tests**

Run: `npm test`
Expected: All tests PASS

- [ ] **Step 2: Run TypeScript type check**

Run: `npm run build`
Expected: No errors

- [ ] **Step 3: Verify Ollama model available**

Run: `ollama list | grep mistral`
If not present: `ollama pull mistral`

- [ ] **Step 4: Manual smoke test with dev server**

Run: `npm run dev`

Test via Claude Code MCP:
1. `veles_add` with some text — verify entities appear in output
2. `veles_get` on that resource — verify entities and relationships listed
3. `veles_search` for a related term — verify graph traversal finds it
4. `veles_extract` with `force: true` — verify re-extraction works
5. `veles_stats` — verify entity count appears

- [ ] **Step 5: Final commit if any fixes needed**

```bash
git add -A
git commit -m "fix: integration fixes from smoke testing"
```
