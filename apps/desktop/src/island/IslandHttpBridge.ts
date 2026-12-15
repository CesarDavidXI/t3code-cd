// oxlint-disable effecttsgo/node-builtin-import -- The ingest endpoint is a Node loopback HTTP server.
import * as NodeHttp from "node:http";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as IslandFeedStore from "./IslandFeedStore.ts";

const MAX_BODY_BYTES = 32 * 1024;
const DEFAULT_PORT = 47_391;
const SourceId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
  Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/),
);
const decodeSourceId = Schema.decodeUnknownSync(SourceId);
const isIslandFeedEntry = Schema.is(IslandFeedStore.IslandFeedEntry);

export class IslandHttpBridge extends Context.Service<
  IslandHttpBridge,
  { readonly port: number | null }
>()("@t3tools/desktop/island/IslandHttpBridge") {}

interface RunningBridge {
  readonly port: number;
  readonly close: () => Promise<void>;
}

function respond(response: NodeHttp.ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

function routeSourceId(pathname: string): string | null {
  const match = /^\/feeds\/([a-z0-9][a-z0-9-]{0,79})$/.exec(pathname);
  if (!match) return null;
  return decodeSourceId(match[1]);
}

function handleRequest(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse): void {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (request.method === "GET" && url.pathname === "/health") {
    respond(response, 200, { ok: true });
    return;
  }
  if (request.method === "GET" && url.pathname === "/feeds") {
    void IslandFeedStore.readActiveFeeds().then(
      (feeds) => respond(response, 200, feeds),
      (error: unknown) => respond(response, 500, { error: String(error) }),
    );
    return;
  }
  if (request.method === "POST" && url.pathname.startsWith("/feeds/")) {
    const sourceId = routeSourceId(url.pathname);
    if (sourceId === null) {
      respond(response, 400, { error: "Invalid sourceId." });
      request.resume();
      return;
    }
    if (!request.headers["content-type"]?.startsWith("application/json")) {
      respond(response, 415, { error: "Expected application/json." });
      request.resume();
      return;
    }
    let byteCount = 0;
    let oversized = Number(request.headers["content-length"] ?? 0) > MAX_BODY_BYTES;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteCount += buffer.byteLength;
      if (byteCount > MAX_BODY_BYTES) {
        oversized = true;
        chunks.length = 0;
      } else if (!oversized) {
        chunks.push(buffer);
      }
    });
    request.on("end", () => {
      if (oversized) {
        respond(response, 413, { error: "Feed body exceeds 32 KiB." });
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        respond(response, 400, { error: "Invalid JSON." });
        return;
      }
      if (!isIslandFeedEntry(payload) || payload.sourceId !== sourceId) {
        respond(response, 400, { error: "Feed entry is invalid or sourceId does not match." });
        return;
      }
      void IslandFeedStore.writeFeed(payload).then(
        () => respond(response, 200, { ok: true }),
        (error: unknown) => respond(response, 400, { error: String(error) }),
      );
    });
    return;
  }
  if (request.method === "DELETE" && url.pathname.startsWith("/feeds/")) {
    const sourceId = routeSourceId(url.pathname);
    if (sourceId === null) {
      respond(response, 400, { error: "Invalid sourceId." });
      return;
    }
    void IslandFeedStore.removeFeed(sourceId).then(
      () => respond(response, 200, { ok: true }),
      (error: unknown) => respond(response, 500, { error: String(error) }),
    );
    return;
  }
  respond(response, 404, { error: "Not found." });
}

async function listen(port: number): Promise<RunningBridge | undefined> {
  const server = NodeHttp.createServer(handleRequest);
  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.removeListener("listening", resolve);
      if (error.code === "EADDRINUSE") resolve();
      else reject(error);
    };
    server.once("error", onError);
    server.once("listening", () => {
      server.removeListener("error", onError);
      resolve();
    });
    server.listen(port, "127.0.0.1");
  });
  if (!server.listening) return undefined;
  const address = server.address();
  if (address === null || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("Island HTTP bridge did not bind to a TCP port.");
  }
  return {
    port: address.port,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

export const startIslandHttpBridge = Effect.fn("desktop.island.httpBridge.start")(
  function* (options: {
    readonly port: number;
  }): Effect.fn.Return<RunningBridge | undefined, never> {
    return yield* Effect.promise(() => listen(options.port));
  },
);

function resolvePort(environment: Record<string, string | undefined>): number {
  const value = environment.C3_ISLAND_PORT;
  if (value === undefined) return DEFAULT_PORT;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("C3_ISLAND_PORT must be an integer from 1 to 65535.");
  }
  return port;
}

export const layer = Layer.effect(
  IslandHttpBridge,
  Effect.acquireRelease(
    Effect.gen(function* () {
      const environment = yield* HostProcess.Environment;
      const bridge = yield* Effect.promise(() => listen(resolvePort(environment)));
      if (bridge === undefined) {
        yield* Effect.logInfo("Island HTTP bridge already has an owner; skipping this instance.");
        return { bridge, service: IslandHttpBridge.of({ port: null }) };
      }
      return { bridge, service: IslandHttpBridge.of({ port: bridge.port }) };
    }),
    ({ bridge }) => (bridge === undefined ? Effect.void : Effect.promise(bridge.close)),
  ).pipe(Effect.map(({ service }) => service)),
);
