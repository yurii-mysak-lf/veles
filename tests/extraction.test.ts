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
      expect(windows[0].length).toBe(3000);
      expect(windows[1].length).toBe(3000);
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
      const response1 = {
        entities: [{ name: "typescript", type: "technology" }],
        triples: [],
      };
      const response2 = {
        entities: [{ name: "neo4j", type: "technology" }],
        triples: [],
      };
      const response3 = {
        entities: [],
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
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ message: { content: JSON.stringify(response3) } }),
        });

      const longText = "TypeScript ".repeat(400) + "Neo4j ".repeat(400);
      const result = await extractEntities(longText);

      expect(result.entities).toHaveLength(2);
      const names = result.entities.map((e) => e.name);
      expect(names).toContain("typescript");
      expect(names).toContain("neo4j");
    });
  });
});
