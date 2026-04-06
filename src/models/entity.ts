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
