import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  PeerLinkError,
  ThreadId,
  type FailoverThreadLease,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerConfig from "../config.ts";
import * as FailoverAuthority from "./FailoverAuthority.ts";
import * as FailoverHttp from "./FailoverHttp.ts";
import * as FailoverPeerClient from "./FailoverPeerClient.ts";
import * as FailoverSnapshotSync from "./FailoverSnapshotSync.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";

const clientEnvironmentId = EnvironmentId.make("environment-failover-client");
const peerEnvironmentId = EnvironmentId.make("environment-failover-peer");
const threadId = ThreadId.make("thread:failover:peer-client");
const lease: FailoverThreadLease = {
  threadId,
  profile: "personal",
  sourceEnvironmentId: clientEnvironmentId,
  standbyEnvironmentId: peerEnvironmentId,
  ownerEnvironmentId: clientEnvironmentId,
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

const routes = FailoverHttp.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.succeed(FailoverAuthority.FailoverAuthority, {
        getLease: () => Effect.succeed(lease),
      } as never),
      Layer.succeed(FailoverSnapshotSync.FailoverSnapshotSync, {} as never),
      Layer.succeed(ProjectStore.ProjectStoreV2, {} as never),
      Layer.succeed(ServerConfig.ServerConfig, { stateDir: "C:\\state" } as never),
    ),
  ),
);

it.effect("uses the linked peer's authenticated HTTP routes and probes reachability", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* servePeer(
        descriptorOf(peerEnvironmentId, "Failover peer"),
        Layer.empty,
        routes,
      );
      const linking = yield* layerLinkingEnvironment(
        descriptorOf(clientEnvironmentId, "Failover client"),
      ).pipe(Layer.build);
      const links = Context.get(linking, PeerLinks.PeerLinks);
      yield* linkTo(links, peer);
      const clientContext = yield* FailoverPeerClient.layer.pipe(
        Layer.provide(Layer.mergeAll(Layer.succeedContext(linking), FetchHttpClient.layer)),
        Layer.build,
      );
      const client = Context.get(clientContext, FailoverPeerClient.FailoverPeerClient);

      expect(yield* client.getLease(peerEnvironmentId, { threadId, profile: "personal" })).toEqual(
        lease,
      );
      const status = yield* client.getStatus(peerEnvironmentId, { threadId, profile: "personal" });
      expect(status).toEqual(lease);
      expect(yield* client.probeReachable(peerEnvironmentId)).toBe(true);
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeHttpServer.layerTest,
        Layer.succeed(FailoverSnapshotSync.FailoverSnapshotSync, {} as never),
        Layer.succeed(ProjectStore.ProjectStoreV2, {} as never),
      ),
    ),
  ),
);

it.effect("reports an unreachable or unavailable peer as false", () =>
  Effect.gen(function* () {
    const context = yield* FailoverPeerClient.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(PeerLinks.PeerLinks, {
            resolve: () =>
              Effect.fail(
                new PeerLinkError({
                  reason: "unreachable",
                  message: "The linked environment did not answer.",
                }),
              ),
          } as unknown as PeerLinks.PeerLinks["Service"]),
          FetchHttpClient.layer,
        ),
      ),
      Layer.build,
    );
    const client = Context.get(context, FailoverPeerClient.FailoverPeerClient);

    expect(yield* client.probeReachable(peerEnvironmentId)).toBe(false);
  }),
);
