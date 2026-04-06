import dotenv from "dotenv";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

dotenv.config({ path: resolve(__dirname, "../.env") });

import { config } from "../src/config.js";
import { getSession, verifyConnectivity, int } from "../src/core/neo4j.js";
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
        ? { skip: int(processed), limit: int(BATCH_SIZE) }
        : { limit: int(BATCH_SIZE) };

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
