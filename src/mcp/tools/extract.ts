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
