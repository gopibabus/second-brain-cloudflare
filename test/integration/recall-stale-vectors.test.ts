/**
 * Vectorize applies deletes and inserts late. Until it catches up, a dense query returns ids of notes that are already
 * forgotten, and none for a note just saved. The saved note is then reachable only through the keyword arm, and must not
 * lose its place to ids that no longer have a row, or to distilled words that no note contains.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULTS } from "../../src/config";
import { FTS_READY_KV_KEY } from "../../src/constants";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { resetFtsReadyMemo } from "../../src/recall/fts";
import { recallEntries } from "../../src/recall/search";
import { makeMemoryKV, makeTestEnv, makeVectorizeMock } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";

const ctx = { waitUntil: (_: Promise<unknown>) => {} } as unknown as ExecutionContext;
let sqlite: SqliteD1;

const vector = (seed: number) => Array.from({ length: 384 }, (_, k) => Math.sin(k * (seed + 1)));
const denseHit = (id: string, i: number) => ({
  id: `${id}:abc:0`, score: 0.6 - i * 0.02, values: vector(i), metadata: { parentId: id, created_at: 1_000, content: "an old note" },
});

async function recall(query: string, dense: string[], opts: { ftsReady?: boolean; hops?: number } = {}) {
  resetFtsReadyMemo();
  const kv = makeMemoryKV();
  if (opts.ftsReady ?? true) await kv.put(FTS_READY_KV_KEY, "1");
  const env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv,
    VECTORIZE: makeVectorizeMock({ query: vi.fn().mockResolvedValue({ matches: dense.map(denseHit) }) }),
  }) as Env;
  const res = await recallEntries({ query, topK: 5, hops: opts.hops ?? 0, synthesize: false }, env, ctx, { ...DEFAULTS });
  return res.matches.map(m => m.id);
}

beforeEach(async () => {
  resetDatabaseInit();
  resetFtsReadyMemo();
  sqlite = makeSqliteD1();
  await initializeDatabase(makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() }) as Env);
  sqlite.seed({ id: "gold", content: "Domain check: the coral-lynx memory", createdAt: Date.now() - 1_000 });
});
afterEach(() => sqlite.close());

const FORGOTTEN = Array.from({ length: 12 }, (_, i) => `forgotten-${i}`);
const FRAMED = "User wants to verify that apps share things - is there a coral-lynx note?";

describe("recall while Vectorize still holds forgotten notes", () => {
  for (const ftsReady of [true, false]) {
    for (const hops of [0, 1]) {
      it(`finds a just-saved note by its name (${ftsReady ? "FTS" : "LIKE"}, hops ${hops})`, async () => {
        expect(await recall("coral-lynx", FORGOTTEN, { ftsReady, hops })).toEqual(["gold"]);
      });

      it(`finds it from a framed question whose rarest words are in no note (${ftsReady ? "FTS" : "LIKE"}, hops ${hops})`, async () => {
        expect(await recall(FRAMED, FORGOTTEN, { ftsReady, hops })).toEqual(["gold"]);
      });
    }
  }

  it("keeps the keyword match beside a live dense neighbour that is not about it", async () => {
    sqlite.seed({ id: "neighbour", content: "Bicycles need chain oil", createdAt: 1_000 });
    expect(await recall(FRAMED, ["neighbour"])).toContain("gold");
  });

  it("finds the name on a brain with other notes, when live neighbours could fill every slot", async () => {
    for (let i = 0; i < 40; i++) sqlite.seed({ id: `other-${i}`, content: `Bicycles need chain oil, part ${i}`, createdAt: 1_000 + i });
    expect(await recall(FRAMED, Array.from({ length: 12 }, (_, i) => `other-${i}`))).toContain("gold");
  });

  it("finds a hyphenated name when only a handful of notes exist", async () => {
    for (let i = 0; i < 5; i++) sqlite.seed({ id: `other-${i}`, content: `Bicycles need chain oil, part ${i}`, createdAt: 1_000 + i });
    expect(await recall(FRAMED, Array.from({ length: 5 }, (_, i) => `other-${i}`))).toContain("gold");
  });

  it("still returns nothing when only forgotten notes match", async () => {
    expect(await recall("granite quarry", FORGOTTEN)).toEqual([]);
  });
});
