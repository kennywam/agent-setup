import { createHash } from "node:crypto";
import type {
  ControlPlane,
  ExternalOperationIdentity,
  ExternalOperation,
  Lease,
  OperationResolution,
} from "./control-plane.ts";

export type RemoteOperationResult =
  | {
      kind: "applied";
      remoteReference: string;
      sourceSystem: string;
      evidenceRef: string;
    }
  | {
      kind: "authoritatively_absent";
      sourceSystem: string;
      evidenceRef: string;
    }
  | { kind: "still_unknown"; sourceSystem: string; evidenceRef: string }
  | {
      kind: "terminal_failure";
      sourceSystem: string;
      evidenceRef: string;
      errorClass: string;
    };
export type RemoteOperationAdapter = {
  /** The adapter must support this stable key or a condition that makes duplicate effects impossible. */
  readonly idempotencyMode:
    | "remote_key"
    | "conditional_revision"
    | "authoritative_lookup";
  reconcile(input: {
    logicalKey: string;
    requestHash: string;
    identity: ExternalOperationIdentity;
    /** When the unresolved request may have been sent, or null if it never was. */
    dispatchedAt: number | null;
  }): Promise<RemoteOperationResult>;
  dispatch(input: {
    logicalKey: string;
    requestHash: string;
    identity: ExternalOperationIdentity;
    payload: Uint8Array;
    candidateSha: string | null;
    baseSha: string | null;
  }): Promise<RemoteOperationResult>;
};
export type OperationRunResult =
  | {
      state: "succeeded";
      operation: ExternalOperation;
      remoteReference: string;
    }
  | { state: "reconciled"; operation: ExternalOperation }
  | { state: "reconcile_required"; operation: ExternalOperation }
  | { state: "terminal"; operation: ExternalOperation };

/** Coordinates durable intents with an external system without claiming exactly-once delivery. */
export class ExternalOperationRunner {
  private readonly control: ControlPlane;
  private readonly remote: RemoteOperationAdapter;
  private readonly verifierId: string;
  constructor(
    control: ControlPlane,
    remote: RemoteOperationAdapter,
    verifierId: string,
  ) {
    if (
      !["remote_key", "conditional_revision", "authoritative_lookup"].includes(
        remote.idempotencyMode,
      )
    )
      throw new Error("external adapter lacks duplicate-effect protection");
    this.control = control;
    this.remote = remote;
    this.verifierId = verifierId;
  }
  private resolve(
    taskId: string,
    identity: ExternalOperationIdentity,
    result: RemoteOperationResult,
  ) {
    const common = {
      verifierId: this.verifierId,
      sourceSystem: result.sourceSystem,
      evidenceRef: result.evidenceRef,
    };
    let resolution: OperationResolution;
    switch (result.kind) {
      case "applied":
        resolution = {
          kind: "effect_found",
          ...common,
          remoteReference: result.remoteReference,
        };
        break;
      case "authoritatively_absent":
        resolution = { kind: "request_absent_terminal", ...common };
        break;
      case "still_unknown":
        resolution = { kind: "still_unknown", ...common };
        break;
      case "terminal_failure":
        resolution = {
          kind: "terminal_failure",
          ...common,
          errorClass: result.errorClass,
        };
        break;
    }
    return this.control.resolveExternalOperation(taskId, identity, resolution);
  }
  private requestHash(payload: Uint8Array) {
    return createHash("sha256").update(payload).digest("hex");
  }
  async execute(input: {
    lease: Lease;
    identity: ExternalOperationIdentity;
    payload: Uint8Array;
    requestHash: string;
    candidateSha?: string;
    baseSha?: string;
  }): Promise<OperationRunResult> {
    if (
      !(input.payload instanceof Uint8Array) ||
      input.payload.byteLength > 1_000_000
    )
      throw new Error(
        "external request payload exceeds bounded in-memory limit",
      );
    const payload = new Uint8Array(input.payload);
    const calculated = this.requestHash(payload);
    if (
      !/^[a-f0-9]{64}$/.test(input.requestHash) ||
      calculated !== input.requestHash
    )
      throw new Error("external request payload hash mismatch");
    const prepared = this.control.prepareExternalOperation(
      input.lease,
      input.identity,
      input.requestHash,
      { candidateSha: input.candidateSha, baseSha: input.baseSha },
    );
    if (prepared.decision === "complete")
      return {
        state: "succeeded",
        operation: prepared.operation,
        remoteReference: prepared.operation.remoteReference!,
      };
    if (prepared.decision === "terminal")
      return { state: "terminal", operation: prepared.operation };
    if (prepared.decision === "reconcile") {
      // The unresolved operation can be a different one that targets the same resource.
      const { taskId, repositoryId, targetResource, operationType, logicalActionId } =
        prepared.operation;
      const identity = { repositoryId, targetResource, operationType, logicalActionId };
      const observed = await this.remote.reconcile({
        logicalKey: prepared.operation.logicalKey,
        requestHash: prepared.operation.requestHash,
        identity,
        dispatchedAt:
          prepared.operation.state === "prepared"
            ? null
            : this.control.externalOperationDispatchedAt(taskId, identity),
      });
      const operation = this.resolve(taskId, identity, observed);
      const requested =
        this.control.externalOperation(input.lease.taskId, input.identity)
          ?.logicalKey === operation.logicalKey;
      if (!requested) return { state: "reconciled", operation };
      if (observed.kind === "applied")
        return {
          state: "succeeded",
          operation,
          remoteReference: observed.remoteReference,
        };
      if (observed.kind === "terminal_failure")
        return { state: "terminal", operation };
      return { state: "reconciled", operation };
    }
    if (
      !this.control.markExternalOperationInFlight(input.lease, input.identity)
    )
      return { state: "reconcile_required", operation: prepared.operation };
    try {
      const result = await this.remote.dispatch({
        logicalKey: prepared.operation.logicalKey,
        requestHash: prepared.operation.requestHash,
        identity: input.identity,
        payload,
        candidateSha: prepared.operation.candidateSha,
        baseSha: prepared.operation.baseSha,
      });
      const operation = this.resolve(
        input.lease.taskId,
        input.identity,
        result,
      );
      if (result.kind === "applied")
        return {
          state: "succeeded",
          operation,
          remoteReference: result.remoteReference,
        };
      if (result.kind === "terminal_failure")
        return { state: "terminal", operation };
      return { state: "reconciled", operation };
    } catch {
      try {
        const operation = this.control.markExternalOperationUnknown(
          input.lease,
          input.identity,
          "transport_ambiguous",
        );
        return { state: "reconcile_required", operation };
      } catch {
        const operation = this.control.externalOperation(
          input.lease.taskId,
          input.identity,
        );
        if (!operation)
          throw new Error("durable external operation intent was lost");
        return { state: "reconcile_required", operation };
      }
    }
  }
}
