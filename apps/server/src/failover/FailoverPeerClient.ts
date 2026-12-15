import {
  EnvironmentId,
  FailoverCheckOwnershipInput,
  FailoverEnrollInput,
  FailoverFenceInput,
  FailoverGetLeaseInput,
  FailoverHandbackInput,
  FailoverLeaseRenewInput,
  FailoverPromoteInput,
  FailoverSnapshotUploadInput,
  FailoverSnapshotDownloadResult,
  FailoverThreadLease,
  FailoverUnenrollInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";

import * as PeerLinks from "../peer/PeerLinks.ts";

const PROBE_TIMEOUT = Duration.seconds(3);
const SnapshotUploadResult = Schema.Struct({ snapshotHash: Schema.String });
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

type FailoverPeerOperation =
  | "enroll"
  | "renewLease"
  | "markFenced"
  | "promoteStandby"
  | "completeHandback"
  | "unenroll"
  | "getLease"
  | "getStatus"
  | "checkOwnership"
  | "uploadSnapshot"
  | "downloadSnapshot";

export class FailoverPeerClientError extends Schema.TaggedError<FailoverPeerClientError>()(
  "FailoverPeerClientError",
  {
    operation: Schema.Literals([
      "enroll",
      "renewLease",
      "markFenced",
      "promoteStandby",
      "completeHandback",
      "unenroll",
      "getLease",
      "getStatus",
      "checkOwnership",
      "uploadSnapshot",
      "downloadSnapshot",
    ]),
    reason: Schema.Literals(["unreachable", "rejected", "invalid_request", "invalid_response"]),
    status: Schema.optionalKey(Schema.Number),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "The linked environment could not complete the failover request.";
  }
}

export class FailoverPeerClient extends Context.Service<
  FailoverPeerClient,
  {
    readonly enroll: (
      environmentId: EnvironmentId,
      input: FailoverEnrollInput,
    ) => Effect.Effect<FailoverThreadLease, FailoverPeerClientError>;
    readonly renewLease: (
      environmentId: EnvironmentId,
      input: FailoverLeaseRenewInput,
    ) => Effect.Effect<FailoverThreadLease, FailoverPeerClientError>;
    readonly markFenced: (
      environmentId: EnvironmentId,
      input: FailoverFenceInput,
    ) => Effect.Effect<FailoverThreadLease, FailoverPeerClientError>;
    readonly promoteStandby: (
      environmentId: EnvironmentId,
      input: FailoverPromoteInput,
    ) => Effect.Effect<FailoverThreadLease, FailoverPeerClientError>;
    readonly completeHandback: (
      environmentId: EnvironmentId,
      input: FailoverHandbackInput,
    ) => Effect.Effect<FailoverThreadLease, FailoverPeerClientError>;
    readonly unenroll: (
      environmentId: EnvironmentId,
      input: FailoverUnenrollInput,
    ) => Effect.Effect<FailoverThreadLease, FailoverPeerClientError>;
    readonly getLease: (
      environmentId: EnvironmentId,
      input: FailoverGetLeaseInput,
    ) => Effect.Effect<FailoverThreadLease, FailoverPeerClientError>;
    readonly getStatus: (
      environmentId: EnvironmentId,
      input: FailoverGetLeaseInput,
    ) => Effect.Effect<FailoverThreadLease, FailoverPeerClientError>;
    readonly checkOwnership: (
      environmentId: EnvironmentId,
      input: FailoverCheckOwnershipInput,
    ) => Effect.Effect<FailoverThreadLease, FailoverPeerClientError>;
    readonly uploadSnapshot: (
      environmentId: EnvironmentId,
      input: FailoverSnapshotUploadInput,
    ) => Effect.Effect<typeof SnapshotUploadResult.Type, FailoverPeerClientError>;
    readonly downloadSnapshot: (
      environmentId: EnvironmentId,
      input: FailoverGetLeaseInput,
    ) => Effect.Effect<FailoverSnapshotDownloadResult, FailoverPeerClientError>;
    readonly probeReachable: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
    readonly probeSourceReachable: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
  }
>()("t3/failover/FailoverPeerClient") {}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;

  const failure = (
    operation: FailoverPeerOperation,
    reason: FailoverPeerClientError["reason"],
    cause: unknown,
    status?: number,
  ) =>
    new FailoverPeerClientError({
      operation,
      reason,
      cause,
      ...(status === undefined ? {} : { status }),
    });

  const request = Effect.fn("FailoverPeerClient.request")(function* <
    S extends Schema.Decoder<unknown>,
  >(input: {
    readonly environmentId: EnvironmentId;
    readonly operation: FailoverPeerOperation;
    readonly path: string;
    readonly schema: S;
    readonly body?: unknown;
  }) {
    const peer = yield* links
      .resolve(input.environmentId)
      .pipe(Effect.mapError((cause) => failure(input.operation, "unreachable", cause)));
    const body =
      input.body === undefined
        ? undefined
        : yield* encodeJson(input.body).pipe(
            Effect.mapError((cause) => failure(input.operation, "invalid_request", cause)),
          );
    const base =
      body === undefined
        ? HttpClientRequest.get(`${peer.url}${input.path}`)
        : HttpClientRequest.post(`${peer.url}${input.path}`).pipe(
            HttpClientRequest.setBody(HttpBody.text(body, "application/json")),
          );
    const response = yield* httpClient
      .execute(base.pipe(HttpClientRequest.setHeader("authorization", `Bearer ${peer.token}`)))
      .pipe(
        Effect.timeout(PeerLinks.probeTimeout(peer.url)),
        Effect.mapError((cause) => failure(input.operation, "unreachable", cause)),
      );
    if (response.status < 200 || response.status >= 300) {
      return yield* failure(
        input.operation,
        "rejected",
        new Error("The linked environment returned a non-success status."),
        response.status,
      );
    }
    return yield* HttpClientResponse.schemaBodyJson(input.schema)(response).pipe(
      Effect.mapError((cause) => failure(input.operation, "invalid_response", cause)),
    );
  });

  const enroll: FailoverPeerClient["Service"]["enroll"] = Effect.fn("FailoverPeerClient.enroll")(
    function* (environmentId, input) {
      return yield* request({
        environmentId,
        operation: "enroll",
        path: "/api/failover/leases/enroll",
        schema: FailoverThreadLease,
        body: input,
      });
    },
  );

  const renewLease: FailoverPeerClient["Service"]["renewLease"] = Effect.fn(
    "FailoverPeerClient.renewLease",
  )(function* (environmentId, input) {
    return yield* request({
      environmentId,
      operation: "renewLease",
      path: "/api/failover/leases/renew",
      schema: FailoverThreadLease,
      body: input,
    });
  });

  const markFenced: FailoverPeerClient["Service"]["markFenced"] = Effect.fn(
    "FailoverPeerClient.markFenced",
  )(function* (environmentId, input) {
    return yield* request({
      environmentId,
      operation: "markFenced",
      path: "/api/failover/leases/fence",
      schema: FailoverThreadLease,
      body: input,
    });
  });

  const promoteStandby: FailoverPeerClient["Service"]["promoteStandby"] = Effect.fn(
    "FailoverPeerClient.promoteStandby",
  )(function* (environmentId, input) {
    return yield* request({
      environmentId,
      operation: "promoteStandby",
      path: "/api/failover/leases/promote",
      schema: FailoverThreadLease,
      body: input,
    });
  });

  const completeHandback: FailoverPeerClient["Service"]["completeHandback"] = Effect.fn(
    "FailoverPeerClient.completeHandback",
  )(function* (environmentId, input) {
    return yield* request({
      environmentId,
      operation: "completeHandback",
      path: "/api/failover/leases/handback",
      schema: FailoverThreadLease,
      body: input,
    });
  });

  const unenroll: FailoverPeerClient["Service"]["unenroll"] = Effect.fn(
    "FailoverPeerClient.unenroll",
  )(function* (environmentId, input) {
    return yield* request({
      environmentId,
      operation: "unenroll",
      path: "/api/failover/leases/unenroll",
      schema: FailoverThreadLease,
      body: input,
    });
  });

  const getLease: FailoverPeerClient["Service"]["getLease"] = Effect.fn(
    "FailoverPeerClient.getLease",
  )(function* (environmentId, input) {
    return yield* request({
      environmentId,
      operation: "getLease",
      path: `/api/failover/leases/${encodeURIComponent(input.threadId)}?profile=${input.profile}`,
      schema: FailoverThreadLease,
    });
  });

  const getStatus: FailoverPeerClient["Service"]["getStatus"] = Effect.fn(
    "FailoverPeerClient.getStatus",
  )(function* (environmentId, input) {
    return yield* request({
      environmentId,
      operation: "getStatus",
      path: `/api/failover/leases/${encodeURIComponent(input.threadId)}?profile=${input.profile}`,
      schema: FailoverThreadLease,
    });
  });

  const checkOwnership: FailoverPeerClient["Service"]["checkOwnership"] = Effect.fn(
    "FailoverPeerClient.checkOwnership",
  )(function* (environmentId, input) {
    return yield* request({
      environmentId,
      operation: "checkOwnership",
      path: "/api/failover/leases/check-ownership",
      schema: FailoverThreadLease,
      body: input,
    });
  });

  const uploadSnapshot: FailoverPeerClient["Service"]["uploadSnapshot"] = Effect.fn(
    "FailoverPeerClient.uploadSnapshot",
  )(function* (environmentId, input) {
    return yield* request({
      environmentId,
      operation: "uploadSnapshot",
      path: "/api/failover/snapshots/import",
      schema: SnapshotUploadResult,
      body: input,
    });
  });

  const downloadSnapshot: FailoverPeerClient["Service"]["downloadSnapshot"] = Effect.fn(
    "FailoverPeerClient.downloadSnapshot",
  )(function* (environmentId, input) {
    return yield* request({
      environmentId,
      operation: "downloadSnapshot",
      path: `/api/failover/snapshots/${encodeURIComponent(input.threadId)}?profile=${input.profile}&includeBundle=true`,
      schema: FailoverSnapshotDownloadResult,
    });
  });

  const probeReachable: FailoverPeerClient["Service"]["probeReachable"] = Effect.fn(
    "FailoverPeerClient.probeReachable",
  )(function* (environmentId) {
    const result = yield* links.resolve(environmentId).pipe(
      Effect.flatMap((peer) =>
        httpClient
          .execute(HttpClientRequest.get(`${peer.url}/.well-known/t3/environment`))
          .pipe(
            Effect.flatMap((response) =>
              response.text.pipe(Effect.as(response.status >= 200 && response.status < 300)),
            ),
          ),
      ),
      Effect.timeoutOption(PROBE_TIMEOUT),
      Effect.map(Option.getOrElse(() => false)),
      Effect.catchCause(() => Effect.succeed(false)),
    );
    return result;
  });

  return FailoverPeerClient.of({
    enroll,
    renewLease,
    markFenced,
    promoteStandby,
    completeHandback,
    unenroll,
    getLease,
    getStatus,
    checkOwnership,
    uploadSnapshot,
    downloadSnapshot,
    probeReachable,
    probeSourceReachable: probeReachable,
  });
});

export const layer = Layer.effect(FailoverPeerClient, make);
