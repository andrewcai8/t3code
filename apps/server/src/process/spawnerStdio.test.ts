// @effect-diagnostics nodeBuiltinImport:off - the piped stdout is a real unix socket, the kind the launcher helper hands the server.
import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

// More than the sockets and streams between the child and a reader can hold.
const OUTPUT_BYTES = 1_000_000;

/** A command that has written `OUTPUT_BYTES` to its piped stdout and exited. */
const exitedCommand = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped();
  const socketPath = path.join(directory, "stdout");
  const listener = yield* Effect.acquireRelease(
    Effect.sync(() => NodeNet.createServer().listen(socketPath)),
    (server) => Effect.sync(() => server.close()),
  );
  const accepted = NodeEvents.once(listener, "connection") as Promise<[NodeNet.Socket]>;
  const writer = NodeNet.connect(socketPath);
  const [stdout] = yield* Effect.promise(() => accepted);
  const child = Object.assign(new NodeEvents.EventEmitter(), {
    // No process has this ID, so nothing the spawner signals can reach one.
    pid: 2_147_483_647,
    exitCode: null,
    signalCode: null,
    stdin: null,
    stdout,
    stderr: null,
    stdio: [null, stdout, null],
    kill: () => true,
    ref: () => {},
    unref: () => {},
  });
  const context = yield* Layer.build(
    NodeChildProcessSpawner.layerWithSpawn(() => {
      process.nextTick(() => child.emit("spawn"));
      return child;
    }).pipe(Layer.provide(NodeServices.layer)),
  );
  return {
    stdout,
    spawner: Context.get(context, ChildProcessSpawner.ChildProcessSpawner),
    exit: () => {
      writer.end(Buffer.alloc(OUTPUT_BYTES));
      child.emit("exit", 0, null);
    },
  };
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("spawner stdio", () => {
  it.live("closes the stdout of a command whose output nobody read", () =>
    Effect.gen(function* () {
      const command = yield* exitedCommand;
      const closed = NodeEvents.once(command.stdout, "close");
      yield* Effect.gen(function* () {
        const handle = yield* command.spawner.spawn(ChildProcess.make("fake"));
        command.exit();
        yield* handle.exitCode;
      }).pipe(Effect.scoped);
      yield* Effect.promise(() => closed);
      expect(command.stdout.destroyed).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("still delivers all of a command's output when it is read after the command exited", () =>
    Effect.gen(function* () {
      const command = yield* exitedCommand;
      const output = yield* Effect.gen(function* () {
        const handle = yield* command.spawner.spawn(ChildProcess.make("fake"));
        command.exit();
        yield* handle.exitCode;
        return yield* Stream.runFold(
          handle.stdout,
          () => 0,
          (bytes, chunk) => bytes + chunk.length,
        );
      }).pipe(Effect.scoped);
      expect(output).toBe(OUTPUT_BYTES);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
