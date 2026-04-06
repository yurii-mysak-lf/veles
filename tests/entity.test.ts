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

      const autoTags = await storeExtractionResult("res-1", result, mockSession as any);

      expect(mockRun).toHaveBeenCalled();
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

      await storeExtractionResult("res-1", result, mockSession as any);

      const calls = mockRun.mock.calls.map((c) => c[0] as string);
      const tripleCall = calls.find((q) => q.includes("RELATES_TO"));
      expect(tripleCall).toBeDefined();
      expect(tripleCall).toContain("type:");
    });

    it("returns empty array for empty extraction result", async () => {
      const result: ExtractionResult = { entities: [], triples: [] };
      const autoTags = await storeExtractionResult("res-1", result, mockSession as any);
      expect(autoTags).toEqual([]);
    });
  });

  describe("deleteEntityMentions", () => {
    it("deletes MENTIONS edges but not Entity nodes", async () => {
      // Mock a response with a record
      mockRun.mockResolvedValueOnce({
        records: [
          {
            get: vi.fn().mockReturnValue(0),
          },
        ],
      });

      await deleteEntityMentions("res-1", mockSession as any);

      const calls = mockRun.mock.calls.map((c) => c[0] as string);
      expect(calls.some((q) => q.includes("MENTIONS") && q.includes("DELETE"))).toBe(true);
      expect(calls.some((q) => q.includes("DETACH DELETE") && q.includes("Entity"))).toBe(false);
    });
  });
});
