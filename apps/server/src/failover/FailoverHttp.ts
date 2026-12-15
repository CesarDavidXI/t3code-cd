import * as NodeBuffer from "node:buffer";
import {
  FailoverFenceRequiredError,
  FailoverFenceInput,
  FailoverGenerationConflictError,
  FailoverGetLeaseInput,
  FailoverHandbackInput,
  FailoverLeaseError,
  FailoverLeaseRenewInput,
  FailoverOperationError,
  FailoverProfileMismatchError,
  FailoverPromoteInput,
  FailoverSnapshotDownloadResult,
  FailoverSnapshotUploadInput,
  FailoverThreadLease,
  FailoverCheckOwnershipInput,
  FailoverEnrollInput,
  FailoverUnenrollInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as FailoverAuthority from "./FailoverAuthority.ts";
import * as FailoverSnapshotSync from "./FailoverSnapshotSync.ts";

const PREFIX = "/api/failover";
const NO_STORE = { "cache-control": "no-store" };
const encodeSnapshotDownloadResult = Schema.encodeEffect(
  Schema.toCodecJson(FailoverSnapshotDownloadResult),
);

type AuthorityFailure =
  | FailoverLeaseError
  | FailoverProfileMismatchError
  | FailoverFenceRequiredError
  | FailoverGenerationConflictError
  | FailoverOperationError
  | SqlError.SqlError;

const response = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: NO_STORE });

const refusal = (status: number, reason: string, message: string) =>
  response({ reason, message }, status);

const internalError = refusal(
  500,
  "internal_error",
  "The failover request could not be completed.",
);
const internalFailure = (message: string, cause: unknown) =>
  Effect.logError(message, { cause }).pipe(Effect.as(internalError));

const authFailure = (
  error: EnvironmentAuth.ServerAuthCredentialError | EnvironmentAuth.ServerAuthInternalError,
) =>
  EnvironmentAuth.isServerAuthCredentialError(error)
    ? refusal(401, "unauthorized", "A linked environment session is required.")
    : internalError;

const admitPeer = Effect.fn("FailoverHttp.admitPeer")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) {
    return refusal(403, "origin_not_allowed", "Browser requests are not accepted.");
  }
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const authenticated = yield* auth.authenticateMcpClient(request).pipe(Effect.result);
  if (Result.isFailure(authenticated)) {
    return EnvironmentAuth.isServerAuthCredentialError(authenticated.failure)
      ? authFailure(authenticated.failure)
      : yield* internalFailure(
          "Could not authenticate failover peer request.",
          authenticated.failure,
        );
  }
  if (!authenticated.success.peerLink) {
    return refusal(403, "peer_link_required", "Only a linked environment session is accepted.");
  }
  return { request };
});

const decodeRequestBody = Effect.fn("FailoverHttp.decodeRequestBody")(function* <
  S extends Schema.Decoder<unknown>,
>(schema: S) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return yield* request.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.option,
  );
});

const routeThreadId = (
  request: HttpServerRequest.HttpServerRequest,
  routePrefix: string,
): string | null => {
  const encoded = new URL(request.url, "http://t3.invalid").pathname.slice(routePrefix.length);
  if (encoded.length === 0 || encoded.includes("/")) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
};

const queryInput = <S extends Schema.Decoder<unknown>>(
  schema: S,
  request: HttpServerRequest.HttpServerRequest,
  routePrefix: string,
) => {
  const threadId = routeThreadId(request, routePrefix);
  if (threadId === null) return Option.none<S["Type"]>();
  const url = new URL(request.url, "http://t3.invalid");
  return Schema.decodeOption(schema)({
    threadId,
    profile: url.searchParams.get("profile"),
  });
};

const leaseFailure = (error: FailoverLeaseError) =>
  refusal(error.reason === "not_found" ? 404 : 409, error.reason, error.message);

const fenceFailure = (error: FailoverFenceRequiredError | FailoverGenerationConflictError) =>
  refusal(409, error._tag, error.message);

const profileFailure = (error: FailoverProfileMismatchError) =>
  refusal(403, error._tag, error.message);

const authorityFailureResponse = (
  error: AuthorityFailure,
): Effect.Effect<HttpServerResponse.HttpServerResponse> => {
  switch (error._tag) {
    case "FailoverLeaseError":
      return Effect.succeed(leaseFailure(error));
    case "FailoverProfileMismatchError":
      return Effect.succeed(profileFailure(error));
    case "FailoverFenceRequiredError":
    case "FailoverGenerationConflictError":
      return Effect.succeed(fenceFailure(error));
    case "FailoverOperationError":
    case "SqlError":
      return internalFailure("Failover authority request failed.", error);
  }
};

const encodeLease = Schema.encodeEffect(Schema.toCodecJson(FailoverThreadLease));

const leaseResponse = Effect.fn("FailoverHttp.leaseResponse")(function* <R>(
  effect: Effect.Effect<FailoverThreadLease, AuthorityFailure, R>,
) {
  const result = yield* effect.pipe(Effect.result);
  if (Result.isFailure(result)) {
    return yield* authorityFailureResponse(result.failure);
  }
  const encoded = yield* encodeLease(result.success).pipe(Effect.result);
  return Result.isFailure(encoded)
    ? yield* internalFailure("Could not encode failover lease response.", encoded.failure)
    : response(encoded.success);
});

const enrollRoute = HttpRouter.add(
  "POST",
  `${PREFIX}/leases/enroll`,
  Effect.gen(function* () {
    const admitted = yield* admitPeer();
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const input = yield* decodeRequestBody(FailoverEnrollInput);
    if (Option.isNone(input)) return refusal(400, "invalid_request", "The request was not valid.");
    const authority = yield* FailoverAuthority.FailoverAuthority;
    return yield* leaseResponse(authority.enroll(input.value));
  }),
);

const renewRoute = HttpRouter.add(
  "POST",
  `${PREFIX}/leases/renew`,
  Effect.gen(function* () {
    const admitted = yield* admitPeer();
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const input = yield* decodeRequestBody(FailoverLeaseRenewInput);
    if (Option.isNone(input)) return refusal(400, "invalid_request", "The request was not valid.");
    const authority = yield* FailoverAuthority.FailoverAuthority;
    return yield* leaseResponse(authority.renewLease(input.value));
  }),
);

const fenceRoute = HttpRouter.add(
  "POST",
  `${PREFIX}/leases/fence`,
  Effect.gen(function* () {
    const admitted = yield* admitPeer();
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const input = yield* decodeRequestBody(FailoverFenceInput);
    if (Option.isNone(input)) return refusal(400, "invalid_request", "The request was not valid.");
    const authority = yield* FailoverAuthority.FailoverAuthority;
    return yield* leaseResponse(authority.markFenced(input.value));
  }),
);

const promoteRoute = HttpRouter.add(
  "POST",
  `${PREFIX}/leases/promote`,
  Effect.gen(function* () {
    const admitted = yield* admitPeer();
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const input = yield* decodeRequestBody(FailoverPromoteInput);
    if (Option.isNone(input)) return refusal(400, "invalid_request", "The request was not valid.");
    const authority = yield* FailoverAuthority.FailoverAuthority;
    return yield* leaseResponse(authority.promoteStandby(input.value));
  }),
);

const handbackRoute = HttpRouter.add(
  "POST",
  `${PREFIX}/leases/handback`,
  Effect.gen(function* () {
    const admitted = yield* admitPeer();
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const input = yield* decodeRequestBody(FailoverHandbackInput);
    if (Option.isNone(input)) return refusal(400, "invalid_request", "The request was not valid.");
    const authority = yield* FailoverAuthority.FailoverAuthority;
    return yield* leaseResponse(authority.completeHandback(input.value));
  }),
);

const unenrollRoute = HttpRouter.add(
  "POST",
  `${PREFIX}/leases/unenroll`,
  Effect.gen(function* () {
    const admitted = yield* admitPeer();
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const input = yield* decodeRequestBody(FailoverUnenrollInput);
    if (Option.isNone(input)) return refusal(400, "invalid_request", "The request was not valid.");
    const authority = yield* FailoverAuthority.FailoverAuthority;
    return yield* leaseResponse(authority.unenroll(input.value));
  }),
);

const getLeaseRoute = HttpRouter.add(
  "GET",
  `${PREFIX}/leases/*`,
  Effect.gen(function* () {
    const admitted = yield* admitPeer();
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const input = queryInput(FailoverGetLeaseInput, admitted.request, `${PREFIX}/leases/`);
    if (Option.isNone(input)) return refusal(400, "invalid_request", "The request was not valid.");
    const authority = yield* FailoverAuthority.FailoverAuthority;
    return yield* leaseResponse(authority.getLease(input.value));
  }),
);

const ownershipRoute = HttpRouter.add(
  "POST",
  `${PREFIX}/leases/check-ownership`,
  Effect.gen(function* () {
    const admitted = yield* admitPeer();
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const input = yield* decodeRequestBody(FailoverCheckOwnershipInput);
    if (Option.isNone(input)) return refusal(400, "invalid_request", "The request was not valid.");
    const authority = yield* FailoverAuthority.FailoverAuthority;
    return yield* leaseResponse(authority.checkOwnership(input.value));
  }),
);

const importSnapshotRoute = HttpRouter.add(
  "POST",
  `${PREFIX}/snapshots/import`,
  Effect.gen(function* () {
    const admitted = yield* admitPeer();
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const input = yield* decodeRequestBody(FailoverSnapshotUploadInput);
    if (Option.isNone(input)) return refusal(400, "invalid_request", "The request was not valid.");
    const authority = yield* FailoverAuthority.FailoverAuthority;
    const ownership = yield* authority
      .checkOwnership({
        threadId: input.value.threadId,
        profile: input.value.profile,
        environmentId: input.value.environmentId,
        generation: input.value.generation,
      })
      .pipe(Effect.result);
    if (Result.isFailure(ownership)) {
      return yield* authorityFailureResponse(ownership.failure);
    }
    const lease = ownership.success;
    if (
      input.value.targetProjectId !== lease.targetProjectId ||
      input.value.snapshot.threadId !== input.value.threadId ||
      input.value.snapshot.generation !== input.value.generation
    ) {
      return refusal(409, "generation_conflict", "The snapshot does not match the current lease.");
    }

    const projects = yield* ProjectStore.ProjectStoreV2;
    const projectResult = yield* projects.get(input.value.targetProjectId).pipe(Effect.result);
    if (Result.isFailure(projectResult)) {
      return yield* internalFailure(
        "Could not resolve failover target project.",
        projectResult.failure,
      );
    }
    if (Option.isNone(projectResult.success)) {
      return refusal(404, "project_not_found", "The target project was not found.");
    }
    const bundle = NodeBuffer.Buffer.from(input.value.bundleBase64, "base64");
    if (bundle.toString("base64") !== input.value.bundleBase64) {
      return refusal(400, "invalid_request", "The snapshot bundle was not valid base64.");
    }
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const snapshotSync = yield* FailoverSnapshotSync.FailoverSnapshotSync;
    const imported = yield* snapshotSync
      .importSnapshot({
        targetRepoPath: projectResult.success.value.workspaceRoot,
        stateDir,
        snapshot: input.value.snapshot,
        bundle,
      })
      .pipe(Effect.result);
    if (Result.isFailure(imported)) {
      return yield* internalFailure("Could not import failover snapshot.", imported.failure);
    }
    return response({ snapshotHash: input.value.snapshot.snapshotHash });
  }),
);

const snapshotRoute = HttpRouter.add(
  "GET",
  `${PREFIX}/snapshots/*`,
  Effect.gen(function* () {
    const admitted = yield* admitPeer();
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const input = queryInput(FailoverGetLeaseInput, admitted.request, `${PREFIX}/snapshots/`);
    if (Option.isNone(input)) return refusal(400, "invalid_request", "The request was not valid.");
    const authority = yield* FailoverAuthority.FailoverAuthority;
    const leaseResult = yield* authority.getLease(input.value).pipe(Effect.result);
    if (Result.isFailure(leaseResult)) {
      return yield* authorityFailureResponse(leaseResult.failure);
    }
    const lease = leaseResult.success;

    const { stateDir } = yield* ServerConfig.ServerConfig;
    const snapshotSync = yield* FailoverSnapshotSync.FailoverSnapshotSync;
    const snapshotResult = yield* snapshotSync
      .getSnapshot({
        stateDir,
        threadId: input.value.threadId,
      })
      .pipe(Effect.result);
    if (Result.isFailure(snapshotResult)) {
      return yield* internalFailure(
        "Could not read failover snapshot pointer.",
        snapshotResult.failure,
      );
    }
    const snapshot = snapshotResult.success;
    const url = new URL(admitted.request.url, "http://t3.invalid");
    if (url.searchParams.get("includeBundle") !== "true") return response({ snapshot });

    const projects = yield* ProjectStore.ProjectStoreV2;
    const projectResult = yield* projects.get(lease.targetProjectId).pipe(Effect.result);
    if (Result.isFailure(projectResult)) {
      return yield* internalFailure(
        "Could not resolve failover snapshot project.",
        projectResult.failure,
      );
    }
    if (Option.isNone(projectResult.success)) {
      return refusal(404, "project_not_found", "The target project was not found.");
    }
    const exportedResult = yield* snapshotSync
      .exportSnapshot({
        sourceRepoPath: projectResult.success.value.workspaceRoot,
        threadId: snapshot.threadId,
        generation: snapshot.generation,
        sourceRunId: snapshot.sourceRunId,
        messages: snapshot.messages,
        capturedAt: snapshot.capturedAt,
      })
      .pipe(Effect.result);
    if (Result.isFailure(exportedResult)) {
      return yield* internalFailure(
        "Could not export failover snapshot bundle.",
        exportedResult.failure,
      );
    }
    const exported = exportedResult.success;
    if (exported.bundle === null) {
      return response({ snapshot: exported.snapshot, bundleBase64: "" });
    }
    const result = {
      snapshot: exported.snapshot,
      bundleBase64: NodeBuffer.Buffer.from(exported.bundle).toString("base64"),
    };
    const encoded = yield* encodeSnapshotDownloadResult(result).pipe(Effect.result);
    if (Result.isFailure(encoded)) {
      return yield* internalFailure(
        "Could not encode failover snapshot response.",
        encoded.failure,
      );
    }
    return response(encoded.success);
  }),
);

export const layer = Layer.mergeAll(
  enrollRoute,
  renewRoute,
  fenceRoute,
  promoteRoute,
  handbackRoute,
  unenrollRoute,
  getLeaseRoute,
  ownershipRoute,
  importSnapshotRoute,
  snapshotRoute,
);
