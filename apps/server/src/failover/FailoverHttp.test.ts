import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId, type FailoverThreadLease } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { HttpBody, HttpClient, HttpClientRequest } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerConfig from "../config.ts";
import * as FailoverAuthority from "./FailoverAuthority.ts";
import * as FailoverSnapshotSync from "./FailoverSnapshotSync.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as FailoverHttp from "./FailoverHttp.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";

const source = EnvironmentId.make("failover-source");
const standby = EnvironmentId.make("failover-standby");
const peerEnvironmentId = EnvironmentId.make("environment-failover-peer");
const threadId = ThreadId.make("thread:failover:http");
const snapshot = {
  threadId,
  generation: 1,
  sourceRunId: "run:source",
  checkpointRef: "refs/t3/failover/thread",
  checkpointCommitSha: "commit:checkpoint",
  snapshotHash: "snapshot:hash",
  messages: [],
  capturedAt: "2026-01-01T00:00:00.000Z",
};
const lease: FailoverThreadLease = {
  threadId,
  profile: "personal",
  sourceEnvironmentId: source,
  standbyEnvironmentId: standby,
  ownerEnvironmentId: source,
  sourceProjectId: ProjectId.make("project:source"),
  targetProjectId: ProjectId.make("project:target"),
  generation: 1,
  status: "active",
  leaseExpiresAt: DateTime.makeUnsafe(60_000),
  fencedAt: null,
  lastSnapshotHash: null,
  createdAt: DateTime.makeUnsafe(0),
  updatedAt: DateTime.makeUnsafe(0),
};

const testRoutes = FailoverHttp.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.succeed(FailoverAuthority.FailoverAuthority, {
        getLease: () => Effect.succeed(lease),
      } as never),
      Layer.succeed(FailoverSnapshotSync.FailoverSnapshotSync, {
        getSnapshot: () => Effect.succeed(snapshot),
        exportSnapshot: () => Effect.succeed({ snapshot, bundle: null }),
      } as never),
      Layer.succeed(ProjectStore.ProjectStoreV2, {
        get: () => Effect.succeedSome({ workspaceRoot: "C:\\target" } as never),
      } as never),
      Layer.succeed(ServerConfig.ServerConfig, { stateDir: "C:\\state" } as never),
    ),
  ),
);

it.effect("imports a snapshot only after ownership and project resolution", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const imported = yield* Ref.make<{
        readonly targetRepoPath: string;
        readonly stateDir: string;
        readonly bundle: Uint8Array;
      } | null>(null);
      const routes = FailoverHttp.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(FailoverAuthority.FailoverAuthority, {
              checkOwnership: () => Effect.succeed(lease),
            } as never),
            Layer.succeed(FailoverSnapshotSync.FailoverSnapshotSync, {
              importSnapshot: (input: {
                readonly targetRepoPath: string;
                readonly stateDir: string;
                readonly bundle: Uint8Array;
              }) =>
                Ref.set(imported, {
                  targetRepoPath: input.targetRepoPath,
                  stateDir: input.stateDir,
                  bundle: input.bundle,
                }),
            } as never),
            Layer.succeed(ProjectStore.ProjectStoreV2, {
              get: () => Effect.succeedSome({ workspaceRoot: "C:\\repo" } as never),
            } as never),
            Layer.succeed(ServerConfig.ServerConfig, { stateDir: "C:\\state" } as never),
          ),
        ),
      );
      const peer = yield* servePeer(
        descriptorOf(peerEnvironmentId, "Failover peer"),
        Layer.empty,
        routes,
      );
      const linking = yield* layerLinkingEnvironment(
        descriptorOf(EnvironmentId.make("environment-failover-upload"), "Upload client"),
      ).pipe(Layer.build);
      const links = Context.get(linking, PeerLinks.PeerLinks);
      yield* linkTo(links, peer);
      const resolved = yield* links.resolve(peerEnvironmentId);
      const http = yield* HttpClient.HttpClient;
      const response = yield* http.execute(
        HttpClientRequest.post(`${resolved.url}/api/failover/snapshots/import`).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${resolved.token}`),
          HttpClientRequest.setBody(
            HttpBody.text(
              JSON.stringify({
                threadId,
                profile: "personal",
                environmentId: source,
                generation: 1,
                targetProjectId: lease.targetProjectId,
                snapshot,
                bundleBase64: "AQID",
              }),
              "application/json",
            ),
          ),
        ),
      );
      const responseBody = yield* response.json;

      expect({
        status: response.status,
        body: responseBody,
      }).toEqual({
        status: 200,
        body: { snapshotHash: snapshot.snapshotHash },
      });
      const importedSnapshot = yield* Ref.get(imported);
      expect(importedSnapshot).toMatchObject({
        targetRepoPath: "C:\\repo",
        stateDir: "C:\\state",
      });
      expect(Array.from(importedSnapshot?.bundle ?? [])).toEqual([1, 2, 3]);
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeHttpServer.layerTest,
        FetchHttpClient.layer,
        Layer.succeed(FailoverSnapshotSync.FailoverSnapshotSync, {} as never),
        Layer.succeed(ProjectStore.ProjectStoreV2, {} as never),
      ),
    ),
  ),
);

it.effect("rejects browser requests and admits authenticated peer links", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* servePeer(
        descriptorOf(peerEnvironmentId, "Failover peer"),
        Layer.empty,
        testRoutes,
      );
      const linking = yield* layerLinkingEnvironment(
        descriptorOf("environment-failover-client", "Failover client"),
      ).pipe(Layer.build);
      const links = Context.get(linking, PeerLinks.PeerLinks);
      yield* linkTo(links, peer);
      const resolved = yield* links.resolve(peerEnvironmentId);
      const http = yield* HttpClient.HttpClient;
      const url = `${resolved.url}/api/failover/leases/${encodeURIComponent(threadId)}?profile=personal`;
      const request = (headers: Record<string, string>) =>
        http.execute(
          HttpClientRequest.get(url).pipe(
            HttpClientRequest.setHeaders({
              authorization: `Bearer ${resolved.token}`,
              ...headers,
            }),
          ),
        );

      const peerResponse = yield* request({});
      const peerResponseBody = yield* peerResponse.json;
      expect({
        status: peerResponse.status,
        body: peerResponseBody,
      }).toMatchObject({
        status: 200,
        body: { threadId },
      });
      expect((yield* request({ origin: "https://app.example" })).status).toBe(403);
      expect((yield* http.execute(HttpClientRequest.get(url))).status).toBe(401);

      const snapshotResponse = yield* http.execute(
        HttpClientRequest.get(
          `${resolved.url}/api/failover/snapshots/${encodeURIComponent(threadId)}?profile=personal`,
        ).pipe(HttpClientRequest.setHeader("authorization", `Bearer ${resolved.token}`)),
      );
      expect(snapshotResponse.status).toBe(200);
      expect(yield* snapshotResponse.json).toEqual({ snapshot });

      const snapshotBundleResponse = yield* http.execute(
        HttpClientRequest.get(
          `${resolved.url}/api/failover/snapshots/${encodeURIComponent(threadId)}?profile=personal&includeBundle=true`,
        ).pipe(HttpClientRequest.setHeader("authorization", `Bearer ${resolved.token}`)),
      );
      expect(yield* snapshotBundleResponse.json).toEqual({
        snapshot,
        bundleBase64: "",
      });
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeHttpServer.layerTest,
        FetchHttpClient.layer,
        Layer.succeed(FailoverSnapshotSync.FailoverSnapshotSync, {} as never),
        Layer.succeed(ProjectStore.ProjectStoreV2, {} as never),
      ),
    ),
  ),
);
