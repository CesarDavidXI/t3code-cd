import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const FailoverProfile = Schema.Literals(["personal", "work"]);
export type FailoverProfile = typeof FailoverProfile.Type;

export const FailoverLeaseStatus = Schema.Literals([
  "active",
  "fencing",
  "promoted",
  "handing_back",
  "unenrolled",
]);
export type FailoverLeaseStatus = typeof FailoverLeaseStatus.Type;

export const FailoverThreadLease = Schema.Struct({
  threadId: ThreadId,
  profile: FailoverProfile,
  sourceEnvironmentId: EnvironmentId,
  standbyEnvironmentId: EnvironmentId,
  ownerEnvironmentId: EnvironmentId,
  sourceProjectId: ProjectId,
  targetProjectId: ProjectId,
  generation: PositiveInt,
  status: FailoverLeaseStatus,
  leaseExpiresAt: Schema.DateTimeUtc,
  fencedAt: Schema.NullOr(Schema.DateTimeUtc),
  lastSnapshotHash: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
});
export type FailoverThreadLease = typeof FailoverThreadLease.Type;

export const FailoverEnrollInput = Schema.Struct({
  threadId: ThreadId,
  sourceProfile: FailoverProfile,
  standbyProfile: FailoverProfile,
  sourceEnvironmentId: EnvironmentId,
  standbyEnvironmentId: EnvironmentId,
  sourceProjectId: ProjectId,
  targetProjectId: ProjectId,
  leaseDurationMs: PositiveInt,
});
export type FailoverEnrollInput = typeof FailoverEnrollInput.Type;

export const FailoverLeaseRenewInput = Schema.Struct({
  threadId: ThreadId,
  profile: FailoverProfile,
  environmentId: EnvironmentId,
  generation: PositiveInt,
  leaseDurationMs: PositiveInt,
  lastSnapshotHash: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FailoverLeaseRenewInput = typeof FailoverLeaseRenewInput.Type;

export const FailoverThreadSnapshotSchema = Schema.Struct({
  threadId: Schema.String,
  generation: Schema.Number,
  sourceRunId: Schema.String,
  checkpointRef: Schema.String,
  checkpointCommitSha: Schema.String,
  snapshotHash: Schema.String,
  messages: Schema.Array(Schema.Json).check(Schema.isMaxLength(100)),
  capturedAt: Schema.String,
});
export type FailoverThreadSnapshot = typeof FailoverThreadSnapshotSchema.Type;

export const FailoverSnapshotUploadInput = Schema.Struct({
  threadId: ThreadId,
  profile: FailoverProfile,
  environmentId: EnvironmentId,
  generation: PositiveInt,
  targetProjectId: ProjectId,
  snapshot: FailoverThreadSnapshotSchema,
  bundleBase64: Schema.String,
});
export type FailoverSnapshotUploadInput = typeof FailoverSnapshotUploadInput.Type;

export const FailoverSnapshotDownloadResult = Schema.Struct({
  snapshot: FailoverThreadSnapshotSchema,
  bundleBase64: Schema.String,
});
export type FailoverSnapshotDownloadResult = typeof FailoverSnapshotDownloadResult.Type;

export const FailoverFenceInput = Schema.Struct({
  threadId: ThreadId,
  profile: FailoverProfile,
  sourceEnvironmentId: EnvironmentId,
  generation: PositiveInt,
  yielded: Schema.optionalKey(Schema.Boolean),
});
export type FailoverFenceInput = typeof FailoverFenceInput.Type;

export const FailoverPromoteInput = Schema.Struct({
  threadId: ThreadId,
  profile: FailoverProfile,
  generation: PositiveInt,
});
export type FailoverPromoteInput = typeof FailoverPromoteInput.Type;

export const FailoverHandbackInput = Schema.Struct({
  threadId: ThreadId,
  profile: FailoverProfile,
  generation: PositiveInt,
  leaseDurationMs: PositiveInt,
  lastSnapshotHash: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FailoverHandbackInput = typeof FailoverHandbackInput.Type;

export const FailoverUnenrollInput = Schema.Struct({
  threadId: ThreadId,
  profile: FailoverProfile,
  environmentId: EnvironmentId,
  generation: PositiveInt,
});
export type FailoverUnenrollInput = typeof FailoverUnenrollInput.Type;

export const FailoverGetLeaseInput = Schema.Struct({
  threadId: ThreadId,
  profile: FailoverProfile,
});
export type FailoverGetLeaseInput = typeof FailoverGetLeaseInput.Type;

export const FailoverListLeasesInput = Schema.Struct({
  profile: FailoverProfile,
});
export type FailoverListLeasesInput = typeof FailoverListLeasesInput.Type;

export const FailoverCheckOwnershipInput = Schema.Struct({
  threadId: ThreadId,
  profile: FailoverProfile,
  environmentId: EnvironmentId,
  generation: PositiveInt,
});
export type FailoverCheckOwnershipInput = typeof FailoverCheckOwnershipInput.Type;

export class FailoverLeaseError extends Schema.TaggedError<FailoverLeaseError>()(
  "FailoverLeaseError",
  {
    threadId: ThreadId,
    reason: Schema.Literals([
      "not_found",
      "already_enrolled",
      "not_owner",
      "lease_expired",
      "lease_not_expired",
      "invalid_status",
      "invalid_environment",
    ]),
  },
) {
  override get message(): string {
    return `Failover lease operation failed (${this.reason}) for thread ${this.threadId}.`;
  }
}

export class FailoverProfileMismatchError extends Schema.TaggedError<FailoverProfileMismatchError>()(
  "FailoverProfileMismatchError",
  {
    expectedProfile: FailoverProfile,
    actualProfile: FailoverProfile,
  },
) {
  override get message(): string {
    return "Failover operations are limited to the current profile.";
  }
}

export class FailoverFenceRequiredError extends Schema.TaggedError<FailoverFenceRequiredError>()(
  "FailoverFenceRequiredError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `The source for thread ${this.threadId} must be fenced before promotion.`;
  }
}

export class FailoverGenerationConflictError extends Schema.TaggedError<FailoverGenerationConflictError>()(
  "FailoverGenerationConflictError",
  {
    threadId: ThreadId,
    expectedGeneration: PositiveInt,
    currentGeneration: PositiveInt,
  },
) {
  override get message(): string {
    return `The failover generation changed for thread ${this.threadId}.`;
  }
}

export class FailoverOperationError extends Schema.TaggedError<FailoverOperationError>()(
  "FailoverOperationError",
  {
    operation: Schema.Literals(["read", "write"]),
  },
) {
  override get message(): string {
    return `The failover ${this.operation} operation could not be completed.`;
  }
}
