import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { v4 as uuidv4 } from "uuid";
import { MarkdownTextSplitter } from "@langchain/textsplitters";
import { getResource, updateResource } from "../../models/resource.js";
import { deleteChunksForResource } from "../../models/chunk.js";
import { embedTexts } from "../../core/embeddings.js";
import { getSession } from "../../core/neo4j.js";
import { config } from "../../config.js";
import { detectTicketPatterns, formatTagsWithTickets } from "../../utils/tickets.js";
import { extractEntities } from "../../core/extraction.js";
import { storeExtractionResult, deleteEntityMentions } from "../../models/entity.js";

const splitter = new MarkdownTextSplitter({
  chunkSize: config.chunking.chunkSize,
  chunkOverlap: config.chunking.chunkOverlap,
});

export function registerEditTool(server: McpServer) {
  server.tool(
    "veles_edit",
    "Update resource metadata or content",
    {
      id: z.string().describe("Resource ID to update"),
      title: z.string().optional().describe("New title for the resource"),
      content: z
        .string()
        .optional()
        .describe("New content for the resource"),
      tags: z
        .array(z.string())
        .optional()
        .describe("New tags for the resource (replaces existing tags)"),
    },
    async ({ id, title, content, tags }) => {
      const existing = await getResource(id);

      if (!existing) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Resource not found: ${id}`,
            },
          ],
        };
      }

      if (!title && !content && !tags) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Error: Must provide at least one field to update (title, content, or tags)",
            },
          ],
        };
      }

      // Update the resource metadata
      const updated = await updateResource(id, { title, content, tags });

      let extractionResult: Awaited<ReturnType<typeof extractEntities>> | undefined;

      // If content changed, re-chunk and re-embed
      if (content) {
        // Delete old chunks and entity mentions
        await deleteChunksForResource(id);
        const mentionSession = getSession();
        try {
          await deleteEntityMentions(id, mentionSession);
        } finally {
          await mentionSession.close();
        }

        // Split new content into chunks
        const chunks = await splitter.splitText(content);

        // Generate embeddings and extract entities in parallel
        const [embeddings, extraction] = await Promise.all([
          embedTexts(chunks),
          extractEntities(content),
        ]);
        extractionResult = extraction;

        // Create new chunk nodes in neo4j
        const session = getSession();
        try {
          for (let i = 0; i < chunks.length; i++) {
            const chunkId = uuidv4();
            await session.run(
              `
              MATCH (r:Resource {id: $resourceId})
              CREATE (c:Chunk {
                id: $chunkId,
                content: $content,
                embedding: $embedding,
                position: $position,
                resource_id: $resourceId,
                embedding_model: $embeddingModel
              })
              CREATE (r)-[:HAS_CHUNK]->(c)
              `,
              {
                resourceId: id,
                chunkId,
                content: chunks[i],
                embedding: embeddings[i],
                position: i,
                embeddingModel: config.ollama.model,
              },
            );
          }

          // Link chunks with NEXT relationships for ordering
          if (chunks.length > 1) {
            await session.run(
              `
              MATCH (r:Resource {id: $resourceId})-[:HAS_CHUNK]->(c:Chunk)
              WITH c ORDER BY c.position
              WITH collect(c) AS orderedChunks
              UNWIND range(0, size(orderedChunks) - 2) AS i
              WITH orderedChunks[i] AS current, orderedChunks[i + 1] AS next
              CREATE (current)-[:NEXT]->(next)
              `,
              { resourceId: id },
            );
          }
          // Store extracted entities and auto-tags
          await storeExtractionResult(id, extractionResult!, session);
        } finally {
          await session.close();
        }
      }

      const result = updated!;
      const changes: string[] = [];
      if (title) changes.push("title");
      if (content) changes.push("content (re-chunked and re-embedded)");
      if (tags) changes.push("tags");

      // Detect ticket patterns in updated content
      if (content) {
        const detectedTickets = detectTicketPatterns(content);
        const currentTags = result.tags.map((t: string) => t.toUpperCase());
        const untaggedTickets = detectedTickets.filter(
          (t) => !currentTags.includes(t),
        );
        if (untaggedTickets.length > 0) {
          changes.push(
            `detected ticket references not yet tagged: ${untaggedTickets.join(", ")}`,
          );
        }
        if (extractionResult!.entities.length > 0) {
          changes.push(`entities: ${extractionResult!.entities.length} extracted`);
        }
      }

      return {
        content: [
          {
            type: "text" as const,
            text: [
              `Resource updated successfully.`,
              `  ID: ${result.id}`,
              `  Title: ${result.title}`,
              `  Tags: ${formatTagsWithTickets(result.tags)}`,
              `  Updated fields: ${changes.join(", ")}`,
            ].join("\n"),
          },
        ],
      };
    },
  );
}
