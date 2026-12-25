import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import cursorPeriod from "./testFixtures/cursorPeriod.json" with { type: "json" };
import { readCursorUsageLimits } from "./usageLimits.ts";

it.effect("gives each Cursor pool the billing cycle's pace marker", () =>
  Effect.gen(function* () {
    const limits = yield* readCursorUsageLimits(
      { apiEndpoint: "" },
      { CURSOR_AUTH_TOKEN: "token" },
    ).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(cursorPeriod))),
        ),
      ),
      Effect.provide(NodeServices.layer),
    );
    expect(
      limits.windows.map(({ id, usedPercent, windowDurationMins }) => ({
        id,
        usedPercent,
        windowDurationMins,
      })),
    ).toEqual(
      expect.arrayContaining([
        { id: "totalPercentUsed", usedPercent: 78.14571428571429, windowDurationMins: 44640 },
        { id: "autoPercentUsed", usedPercent: 74.42733333333334, windowDurationMins: 44640 },
        { id: "apiPercentUsed", usedPercent: 100, windowDurationMins: 44640 },
      ]),
    );
    expect(limitsNotice(limits)).toBeNull();
  }),
);
