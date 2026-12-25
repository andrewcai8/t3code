import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { createThreadListEnvironmentsAtom } from "./thread-list-environments";
import { threadSettlementEnvironmentIds } from "./thread-settlement-environments";

const ID = EnvironmentId.make("one");
const OTHER_ID = EnvironmentId.make("two");
const BOX_ID = EnvironmentId.make("offline-box");
const config = {
  providers: [],
  environment: { capabilities: {}, platform: { machine: "laptop" } },
  settings: {},
} as unknown as ServerConfig;

describe("threadSettlementEnvironmentIds", () => {
  it("lets threads on an environment with no loaded config settle", () => {
    const registry = AtomRegistry.make();
    const list = registry.get(
      createThreadListEnvironmentsAtom(
        Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
          new Map([
            [ID, config],
            [OTHER_ID, config],
          ]),
        ),
        Atom.make<ReadonlyArray<EnvironmentId>>([ID, OTHER_ID]),
      ),
    );

    const ids = threadSettlementEnvironmentIds(list, [
      { environmentId: ID },
      { environmentId: OTHER_ID },
      { environmentId: BOX_ID },
    ]);

    expect([...ids].toSorted()).toEqual([ID, OTHER_ID, BOX_ID].toSorted());
    expect(threadSettlementEnvironmentIds(list, [{ environmentId: OTHER_ID }])).toBe(
      list.settlementEnvironmentIds,
    );
  });
});
