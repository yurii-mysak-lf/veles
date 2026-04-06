# Auto Entity Extraction — Design Spec

## Overview

Add automatic entity and relationship extraction to Veles ingestion pipeline using a local Ollama chat model (mistral). Entities are stored as Neo4j nodes, deduplicated by (name, type), and automatically create tags. The graph traversal stage of hybrid search is enhanced to traverse entity connections.

## Goals

- Auto-extract entities (people, projects, technologies, concepts, organizations) during ingestion
- Auto-extract relationships between entities as triples (subject → relation → object)
- Deduplicate entities across resources by normalized name + type
- Auto-tag resources with extracted entity names
- Enhance graph-based retrieval to traverse entity connections
- Provide manual re-extraction tool and batch re-extraction script
- Support full document extraction via windowed approach

## Non-Goals

- Document parsing (PDF/DOCX) — separate future improvement
- Cloud LLM extraction (Claude API) — local Ollama only
- Real-time entity editing UI

---

## Config

New entry in `src/config.ts`:

```typescript
extraction: {
  model: process.env.OLLAMA_EXTRACTION_MODEL || "mistral",
}
```

Reuses existing `ollama.baseUrl`. No new npm dependencies — uses native `fetch` to call Ollama `/api/chat` endpoint.

Prerequisite: `ollama pull mistral`

---

## Neo4j Schema

### New Node: Entity

```
(:Entity {
  id:         string,    // uuid
  name:       string,    // normalized lowercase
  type:       string,    // technology | person | project | concept | organization
  created_at: string,    // ISO timestamp
})
```

### New Relationships

```
(Resource)-[:MENTIONS]->(Entity)
(Entity)-[:RELATES_TO {type: string}]->(Entity)
```

Entity-to-entity relation type stored as property on `:RELATES_TO` edge (not dynamic relationship types) for queryability.

### New Indexes

```cypher
CREATE CONSTRAINT entity_name_type_unique IF NOT EXISTS
FOR (e:Entity) REQUIRE (e.name, e.type) IS UNIQUE

CREATE INDEX entity_name IF NOT EXISTS
FOR (e:Entity) ON (e.name)

CREATE FULLTEXT INDEX entity_search IF NOT EXISTS
FOR (e:Entity) ON EACH [e.name]
```

Added to `initializeIndexes()` in `src/core/neo4j.ts`.

---

## Extraction Module — `src/core/extraction.ts`

### Interface

```typescript
type EntityType = "technology" | "person" | "project" | "concept" | "organization";

interface ExtractedEntity {
  name: string;
  type: EntityType;
}

interface ExtractedTriple {
  subject: ExtractedEntity;
  relation: string;
  object: ExtractedEntity;
}

interface ExtractionResult {
  entities: ExtractedEntity[];
  triples: ExtractedTriple[];
}

function extractEntities(text: string): Promise<ExtractionResult>
```

### Windowed Extraction

For full document coverage, text is split into overlapping windows:

- Window size: ~3000 chars
- Overlap: 500 chars
- Each window gets a separate Ollama chat call
- Results merged and deduplicated by (name, type) for entities and (subject, relation, object) for triples

### Ollama Call

POST to `{baseUrl}/api/chat` with:
- System prompt defining entity types, output format, extraction rules
- User message: the text window
- `format: "json"` to force valid JSON output

### Validation

Response parsed and validated with Zod schema. Normalization:
- Lowercase all entity names
- Deduplicate within result
- Filter out single-character names
- Ensure triple subjects/objects appear in entities list

### Error Handling

Extraction failure returns empty result `{ entities: [], triples: [] }`. Ingestion continues normally — extraction never blocks storage.

---

## Entity Model — `src/models/entity.ts`

### Core Function

```typescript
async function storeExtractionResult(
  resourceId: string,
  result: ExtractionResult,
  session: Session,
): Promise<string[]>  // returns auto-tag names created
```

### Behavior

1. For each entity: `MERGE` on `(name, type)`, create if new
2. Create `(Resource)-[:MENTIONS]->(Entity)` for each entity
3. For each triple: `MERGE` `(Entity)-[:RELATES_TO {type}]->(Entity)`
4. Auto-tag: `MERGE` entity names as `:Tag` nodes, create `:TAGGED_WITH` edges
5. Return list of auto-created tag names

---

## Ingestion Changes — `src/core/ingestion.ts`

### `ingestResource()` New Flow

```
1. Split text → chunks
2. IN PARALLEL:
   a. Embed chunks → vectors[]
   b. Extract entities → ExtractionResult
3. Store Resource + Chunks (existing)
4. Store Entities + MENTIONS + Entity↔Entity relationships (new)
5. Auto-tag with extracted entity names (new)
6. Store manual tags (existing)
7. Store collection link (existing)
```

### Return Type Change

`IngestResult` gains:
```typescript
entityCount: number;
tripleCount: number;
autoTags: string[];
```

---

## Edit Changes — `src/mcp/tools/edit.ts`

When content changes:

```
1. Update Resource metadata (existing)
2. Delete old chunks (existing)
3. Delete old MENTIONS edges from this resource (new — NOT the Entity nodes)
4. IN PARALLEL:
   a. Re-split, re-embed, store new chunks (existing)
   b. Re-extract entities (new)
5. Store new Entities + MENTIONS + auto-tags (new)
```

Only `:MENTIONS` edges are deleted, never Entity nodes — other resources may reference them.

---

## Retrieval Changes — `src/core/retrieval.ts`

### Enhanced Stage 3: Graph Traversal

Current stage 3 only traverses shared tags. Enhanced version adds:

**3a. Shared tags** (existing, unchanged)

**3b. Shared entities:**
```cypher
MATCH (source:Resource {id: sourceId})-[:MENTIONS]->(e:Entity)<-[:MENTIONS]-(related:Resource)
```
Finds resources mentioning the same entities. Score: `sharedEntities / 10.0`

**3c. Entity hops:**
```cypher
MATCH (source:Resource {id: sourceId})-[:MENTIONS]->(e1:Entity)-[:RELATES_TO]-(e2:Entity)<-[:MENTIONS]-(related:Resource)
```
Finds resources connected through related entities. Score: `hops / 15.0` (lower weight for indirect connections).

Merge-and-rank logic unchanged.

---

## Tool Changes

### `veles_add` — Enhanced Output

```
Resource ingested successfully.
  Resource ID: abc-123
  Title: My Document
  Chunks: 5
  Tags: typescript, mcp, neo4j, ollama (4 auto-extracted)
  Entities: 6 extracted, 3 new, 3 existing
  Relationships: 4 extracted
```

### `veles_get` — Show Entities

Adds to output:
```
Entities: typescript (technology), veles (project), mcp (technology)
Entity relationships:
  typescript -[used_in]-> veles
  veles -[uses]-> mcp
```

### `veles_extract` — New Tool (`src/mcp/tools/extract.ts`)

```
veles_extract({
  id: "abc-123",
  force: true,
})
```

1. Fetch resource content
2. Delete existing MENTIONS edges
3. Run extraction
4. Store entities + relationships + auto-tags
5. Return summary

Registered in `src/mcp/server.ts`.

---

## Batch Re-extraction — `scripts/reextract.ts`

```bash
npm run reextract                    # all resources
npm run reextract -- --brain=work    # specific brain
npm run reextract -- --force         # re-extract even if entities exist
```

Behavior:
1. Query all Resource nodes (optionally by brain)
2. Skip resources with existing MENTIONS edges (unless --force)
3. For each: delete old MENTIONS, extract, store results
4. Log progress per resource
5. Print final summary

Resumable: re-running skips already-processed resources unless --force.

`package.json` addition: `"reextract": "tsx scripts/reextract.ts"`

---

## Files Summary

| File | Status | Purpose |
|------|--------|---------|
| `src/config.ts` | Modified | Add extraction.model config |
| `src/core/extraction.ts` | New | Ollama chat, windowed extraction, Zod validation |
| `src/models/entity.ts` | New | storeExtractionResult(), entity helpers |
| `src/core/ingestion.ts` | Modified | Parallel extraction, auto-tags |
| `src/core/retrieval.ts` | Modified | Entity-based graph traversal stages 3b, 3c |
| `src/core/neo4j.ts` | Modified | Entity indexes/constraints |
| `src/mcp/tools/add.ts` | Modified | Richer output with entity counts |
| `src/mcp/tools/edit.ts` | Modified | Re-extract on content change |
| `src/mcp/tools/get.ts` | Modified | Show entities in resource details |
| `src/mcp/tools/extract.ts` | New | Manual extraction tool |
| `src/mcp/server.ts` | Modified | Register veles_extract |
| `scripts/reextract.ts` | New | Batch re-extraction CLI |
| `package.json` | Modified | Add reextract script |
