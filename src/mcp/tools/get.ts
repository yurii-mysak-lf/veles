import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getResource } from "../../models/resource.js";
import { getChunksForResource } from "../../models/chunk.js";
import { getSession } from "../../core/neo4j.js";

export function registerGetTool(server: McpServer) {
  server.tool(
    "veles_get",
    "Get full resource details including content, tags, collections, and chunk count",
    {
      id: z
        .string()
        .describe("Resource ID or title to look up"),
    },
    async ({ id }) => {
      const resource = await getResource(id);

      if (!resource) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Resource not found: ${id}`,
            },
          ],
        };
      }

      const chunks = await getChunksForResource(resource.id);

      // Fetch entities and their relationships
      const entitySession = getSession();
      let entityLines: string[] = [];
      try {
        const entityResult = await entitySession.run(
          `MATCH (r:Resource {id: $id})-[:MENTIONS]->(e:Entity)
           RETURN e.name AS name, e.type AS type
           ORDER BY e.type, e.name`,
          { id: resource.id },
        );
        if (entityResult.records.length > 0) {
          const entities = entityResult.records.map(
            (rec) => `${rec.get("name")} (${rec.get("type")})`,
          );
          entityLines.push(`Entities: ${entities.join(", ")}`);
        }
        const relResult = await entitySession.run(
          `MATCH (r:Resource {id: $id})-[:MENTIONS]->(e1:Entity)-[rel:RELATES_TO]->(e2:Entity)
           RETURN e1.name AS from, rel.type AS relType, e2.name AS to
           ORDER BY e1.name`,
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

      const details = [
        `Title: ${resource.title}`,
        `ID: ${resource.id}`,
        `Type: ${resource.type}`,
        `Source: ${resource.sourcePath || "(none)"}`,
        `Owner: ${resource.owner}`,
        `Created: ${resource.createdAt}`,
        `Updated: ${resource.updatedAt}`,
        `Tags: ${resource.tags.length > 0 ? resource.tags.join(", ") : "(none)"}`,
        `Collections: ${resource.collections.length > 0 ? resource.collections.join(", ") : "(none)"}`,
        `Chunks: ${chunks.length}`,
        ...entityLines,
        ``,
        `--- Content ---`,
        resource.content,
      ].join("\n");

      return {
        content: [
          { type: "text" as const, text: details },
        ],
      };
    },
  );
}
