// The play route against real Mongo and Redis (SPEC §16.4): the event a finish
// appends names the game from the server-side session (SPEC §13.3), the
// response carries what the reducer restored beside joy, scores are taken
// uncapped, and the score heartbeat keeps the session alive.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { closeDb, db } from "@/server/db/client";
import { closeRedis, key, redis } from "@/server/redis/client";
import { records } from "@/server/records";
import { eventsSince } from "@/server/db/repository";
import { PetEngine } from "@/server/engine/engine";
import { CARETAKER_COOKIE, cookieFor } from "@/server/identity";
import { startTestInfra, type TestInfra } from "@/server/testsetup";
import type { Generation } from "@/sim/model";
import { MINIGAMES, type MinigameId } from "@/sim/minigames";
import { TICK_SECONDS } from "@/sim/tuning";

const live = vi.hoisted(() => ({ engine: null as unknown, generation: null as unknown }));
vi.mock("@/server/runtime", () => ({
  runtime: async () => ({ engine: live.engine, generation: async () => live.generation }),
}));

import { POST } from "./route";

const CARETAKER = "bather";
const SCORE = 10;

let infra: TestInfra;
let engine: PetEngine;
let generation: Generation;

// Late morning in the pet's timezone, so the hatched pet is awake.
let fakeNowMs = 1_760_028_800_000;
const advanceClockTicks = (ticks: number): void => {
  fakeNowMs += ticks * TICK_SECONDS * 1000;
};

/** Plant the session `start` would have written for `caretakerId`. */
const plantSession = async (game: MinigameId, ttlMs = 60_000, caretakerId = CARETAKER): Promise<void> => {
  await redis().set(key("minigame"), JSON.stringify({ caretakerId, game }), "PX", ttlMs);
};

const post = async (body: unknown, caretakerId = CARETAKER): Promise<{ status: number; body: Record<string, unknown> }> => {
  const request = new NextRequest("http://localhost/api/play", {
    method: "POST",
    headers: { cookie: `${CARETAKER_COOKIE}=${cookieFor(caretakerId)}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const response = await POST(request);
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

/** Plant a session, then post its finish. */
const finishRun = async (game: MinigameId, score = SCORE): Promise<{ status: number; body: Record<string, unknown> }> => {
  await plantSession(game);
  // `minigame` is not part of the body schema, so a client naming a game here
  // must change nothing.
  return post({ phase: "finish", score, minigame: "natsumi" });
};

const lastCare = async () => {
  const log = await eventsSince(await db(), generation.id, -1);
  const care = log.filter((event) => event.type === "CARE");
  return care[care.length - 1];
};

beforeAll(async () => {
  infra = startTestInfra();
  engine = new PetEngine({ db: await db(), redis: redis(), key, timeZone: "America/Chicago", now: () => fakeNowMs });
  generation = await engine.ensureGeneration();
  live.engine = engine;
  live.generation = generation;
  advanceClockTicks(200);
  await engine.hatch(generation, "Makoto");
  // Long enough for hygiene to have slipped, so there is room to restore.
  advanceClockTicks(400);
}, 120_000);

afterAll(async () => {
  await closeDb();
  await closeRedis();
  infra.stop();
});

describe("POST /api/play finish", () => {
  it("writes the session's game onto the event and returns the hygiene applied", async () => {
    const before = await engine.view(generation);
    const { status, body } = await finishRun("bubblepop");
    expect(status).toBe(200);
    const after = await engine.view(generation);

    const event = await lastCare();
    expect(event).toMatchObject({
      type: "CARE",
      action: "PLAY",
      itemId: "bubblepop",
      minigame: "bubblepop",
      performance: MINIGAMES.bubblepop.performance(SCORE),
    });

    // The clock is frozen, so the only thing that moved hygiene is the bonus.
    const bonus = body.bonus as { need: string; applied: number };
    expect(bonus.need).toBe("hygiene");
    expect(bonus.applied).toBeGreaterThan(0);
    expect(after.needs.hygiene - before.needs.hygiene).toBe(bonus.applied);
    expect(after.lastActionTick.CLEAN).toBe(before.lastActionTick.CLEAN);
  });

  it("a game without a secondary effect still names itself but returns no bonus", async () => {
    advanceClockTicks(60);
    const { status, body } = await finishRun("dustdash");
    expect(status).toBe(200);
    expect(await lastCare()).toMatchObject({ itemId: "dustdash", minigame: "dustdash" });
    expect(body).not.toHaveProperty("bonus");
  });

  // The bug players hit: a run above a hand-estimated ceiling came back
  // `implausible`, paid nothing, and never reached the records.
  it("credits and records a score far above any old ceiling", async () => {
    advanceClockTicks(60);
    const huge = 5_000;
    const { status, body } = await finishRun("simon", huge);
    expect(status).toBe(200);
    expect(body.score).toBe(huge);
    expect(body.coins as number).toBeGreaterThanOrEqual(MINIGAMES.simon.coins(huge));
    expect(await lastCare()).toMatchObject({ minigame: "simon", performance: 150 });
    const board = await records(await db()).findOne({ gameId: "simon", scope: "alltime" });
    expect(board?.score).toBe(huge);
  });

  it("still accepts a finish from a client that sends the retired inputs count", async () => {
    advanceClockTicks(60);
    await plantSession("wheelsprint");
    const { status } = await post({ phase: "finish", score: SCORE, inputs: 3 });
    expect(status).toBe(200);
  });
});

describe("POST /api/play score heartbeat", () => {
  it("renews the owner's session for as long as the run keeps reporting", async () => {
    await plantSession("shuffle", 5_000);
    const { status } = await post({ phase: "score", score: 40 });
    expect(status).toBe(200);
    expect(await redis().pttl(key("minigame"))).toBeGreaterThan(30_000);
  });

  it("does not let another caretaker keep someone else's session alive", async () => {
    await plantSession("shuffle", 5_000);
    const { status } = await post({ phase: "score", score: 40 }, "bystander");
    expect(status).toBe(409);
    expect(await redis().pttl(key("minigame"))).toBeLessThanOrEqual(5_000);
    await redis().del(key("minigame"));
  });
});
