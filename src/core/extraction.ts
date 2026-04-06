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
