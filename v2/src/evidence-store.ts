import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { DatabaseSync } from "node:sqlite";
export type EvidenceType =
  | "implementation"
  | "test"
  | "review"
  | "ci"
  | "authorization";
export type EvidenceOutcome = "claimed" | "passed" | "failed";
export type EvidenceState = "current" | "invalidated";
export type VerifierRole =
  | "controller"
  | "worker"
  | "tester"
  | "reviewer"
  | "ci"
  | "operator";
export type VerifierCredential = { verifierId: string; token: string };
export type Evidence = {
  evidenceId: string;
  taskId: string;
  repositoryId: string;
  revision: string;
  attempt: number;
  leaseFence: number;
  evidenceType: EvidenceType;
  verifierId: string;
  outcome: EvidenceOutcome;
  state: EvidenceState;
  dependencies: string[];
  createdAt: number;
};
export type RevisionUpdate = {
  invalidatedEvidence: string[];
  revision: string;
};
export type LeaseFenceAuthority = {
  isCurrent(
    taskId: string,
    repositoryId: string,
    attempt: number,
    fence: number,
  ): boolean;
};
const roleFor: Record<EvidenceType, VerifierRole> = {
  implementation: "worker",
  test: "tester",
  review: "reviewer",
  ci: "ci",
  authorization: "operator",
};
function identifier(value: string, label: string) {
  if (!/^[A-Za-z0-9_.:/@+-]{1,256}$/.test(value))
    throw new Error(`invalid ${label}`);
  return value;
}
function gitRevision(value: string) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value))
    throw new Error("invalid immutable Git revision");
  return value.toLowerCase();
}
function digest(token: string) {
  return createHash("sha256").update(token).digest();
}
/** Durable append-oriented evidence ledger. Worker claims are never verification evidence. */
export class EvidenceStore {
  private readonly db: DatabaseSync;
  private readonly clock: () => number;
  private readonly fenceAuthority: LeaseFenceAuthority;
  private closed = false;
  constructor(
    path: string,
    fenceAuthority: LeaseFenceAuthority,
    clock: () => number = Date.now,
  ) {
    this.clock = clock;
    this.fenceAuthority = fenceAuthority;
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;",
    );
    try {
      const version = (
        this.db.prepare("PRAGMA user_version").get() as { user_version: number }
      ).user_version;
      if (version > 1)
        throw new Error("evidence schema is newer than this controller");
      if (version === 0) this.initialize();
      const violations = this.db.prepare("PRAGMA foreign_key_check").all(),
        integrity = this.db.prepare("PRAGMA integrity_check").all() as {
          integrity_check: string;
        }[];
      if (
        violations.length ||
        integrity.length !== 1 ||
        integrity[0]?.integrity_check !== "ok"
      )
        throw new Error("evidence store integrity check failed");
    } catch (e) {
      this.db.close();
      throw e;
    }
  }
  private initialize() {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .exec(`CREATE TABLE verifiers(verifier_id TEXT PRIMARY KEY,token_hash BLOB NOT NULL,role TEXT NOT NULL,enabled INTEGER NOT NULL CHECK(enabled IN (0,1)));
  CREATE TABLE task_revisions(task_id TEXT NOT NULL,repository_id TEXT NOT NULL,revision TEXT NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(task_id,repository_id));
  CREATE TABLE evidence(evidence_id TEXT PRIMARY KEY,task_id TEXT NOT NULL,repository_id TEXT NOT NULL,revision TEXT NOT NULL,attempt INTEGER NOT NULL CHECK(attempt BETWEEN 1 AND 10),lease_fence INTEGER NOT NULL CHECK(lease_fence>0),evidence_type TEXT NOT NULL CHECK(evidence_type IN ('implementation','test','review','ci','authorization')),verifier_id TEXT NOT NULL REFERENCES verifiers(verifier_id),outcome TEXT NOT NULL CHECK(outcome IN ('claimed','passed','failed')),state TEXT NOT NULL CHECK(state IN ('current','invalidated')),created_at INTEGER NOT NULL);
  CREATE INDEX evidence_revision ON evidence(task_id,repository_id,revision,evidence_type,state);
  CREATE TABLE evidence_dependencies(evidence_id TEXT NOT NULL REFERENCES evidence(evidence_id),depends_on TEXT NOT NULL REFERENCES evidence(evidence_id),PRIMARY KEY(evidence_id,depends_on),CHECK(evidence_id!=depends_on));
  CREATE TABLE evidence_events(seq INTEGER PRIMARY KEY,evidence_id TEXT NOT NULL REFERENCES evidence(evidence_id),task_id TEXT NOT NULL,repository_id TEXT NOT NULL,event TEXT NOT NULL,verifier_id TEXT NOT NULL REFERENCES verifiers(verifier_id),at INTEGER NOT NULL);PRAGMA user_version=1;`);
      this.verifyIntegrity();
      this.db.exec("COMMIT;");
    } catch (e) {
      this.db.exec("ROLLBACK;");
      throw e;
    }
  }
  private verifyIntegrity() {
    const violations = this.db.prepare("PRAGMA foreign_key_check").all(),
      integrity = this.db.prepare("PRAGMA integrity_check").all() as {
        integrity_check: string;
      }[];
    if (
      violations.length ||
      integrity.length !== 1 ||
      integrity[0]?.integrity_check !== "ok"
    )
      throw new Error("evidence migration integrity check failed");
  }
  close() {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
  registerVerifier(verifierId: string, role: VerifierRole): VerifierCredential {
    identifier(verifierId, "verifier identity");
    if (
      ![
        "controller",
        "worker",
        "tester",
        "reviewer",
        "ci",
        "operator",
      ].includes(role)
    )
      throw new Error("invalid verifier role");
    const token = randomBytes(32).toString("base64url");
    this.db
      .prepare(
        "INSERT INTO verifiers(verifier_id,token_hash,role,enabled) VALUES(?,?,?,1)",
      )
      .run(verifierId, digest(token), role);
    return { verifierId, token };
  }
  revokeVerifier(credential: VerifierCredential) {
    this.authenticate(credential);
    this.db
      .prepare("UPDATE verifiers SET enabled=0 WHERE verifier_id=?")
      .run(credential.verifierId);
  }
  private authenticate(credential: VerifierCredential) {
    identifier(credential.verifierId, "verifier identity");
    const row = this.db
      .prepare(
        "SELECT token_hash,role,enabled FROM verifiers WHERE verifier_id=?",
      )
      .get(credential.verifierId) as
      | { token_hash: Buffer; role: VerifierRole; enabled: number }
      | undefined;
    if (!row || row.enabled !== 1)
      throw new Error("verifier is not authorized");
    const actual = digest(credential.token);
    if (
      actual.length !== row.token_hash.length ||
      !timingSafeEqual(actual, row.token_hash)
    )
      throw new Error("verifier credential rejected");
    return row.role;
  }
  setTaskRevision(
    taskId: string,
    repositoryId: string,
    revision: string,
    credential: VerifierCredential,
  ): RevisionUpdate {
    taskId = identifier(taskId, "task identity");
    repositoryId = identifier(repositoryId, "repository identity");
    revision = gitRevision(revision);
    if (this.authenticate(credential) !== "controller")
      throw new Error("only controller may update task revision");
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const current = this.db
        .prepare(
          "SELECT revision FROM task_revisions WHERE task_id=? AND repository_id=?",
        )
        .get(taskId, repositoryId) as { revision: string } | undefined;
      if (current?.revision === revision) {
        this.db.exec("COMMIT;");
        return { invalidatedEvidence: [], revision };
      }
      const changed = this.db
        .prepare(
          `WITH RECURSIVE stale(evidence_id) AS (SELECT evidence_id FROM evidence WHERE task_id=? AND repository_id=? AND revision!=? AND state='current' UNION SELECT d.evidence_id FROM evidence_dependencies d JOIN stale s ON d.depends_on=s.evidence_id JOIN evidence e ON e.evidence_id=d.evidence_id WHERE e.state='current') SELECT evidence_id FROM stale`,
        )
        .all(taskId, repositoryId, revision) as { evidence_id: string }[];
      const invalidated = changed.map((x) => x.evidence_id);
      for (const id of invalidated) {
        this.db
          .prepare(
            "UPDATE evidence SET state='invalidated' WHERE evidence_id=?",
          )
          .run(id);
        this.event(
          id,
          taskId,
          repositoryId,
          "invalidated_by_revision_change",
          credential.verifierId,
        );
      }
      this.db
        .prepare(
          `INSERT INTO task_revisions(task_id,repository_id,revision,updated_at) VALUES(?,?,?,?) ON CONFLICT(task_id,repository_id) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at`,
        )
        .run(taskId, repositoryId, revision, this.clock());
      this.verifyIntegrity();
      this.db.exec("COMMIT;");
      return { invalidatedEvidence: invalidated, revision };
    } catch (e) {
      this.db.exec("ROLLBACK;");
      throw e;
    }
  }
  record(input: {
    taskId: string;
    repositoryId: string;
    revision: string;
    attempt: number;
    leaseFence: number;
    evidenceType: EvidenceType;
    outcome: EvidenceOutcome;
    credential: VerifierCredential;
    dependencies?: string[];
  }): Evidence {
    const taskId = identifier(input.taskId, "task identity"),
      repositoryId = identifier(input.repositoryId, "repository identity"),
      revision = gitRevision(input.revision);
    if (
      !Number.isSafeInteger(input.attempt) ||
      input.attempt < 1 ||
      input.attempt > 10 ||
      !Number.isSafeInteger(input.leaseFence) ||
      input.leaseFence < 1
    )
      throw new Error("invalid attempt or lease fence");
    const role = this.authenticate(input.credential);
    if (role !== roleFor[input.evidenceType])
      throw new Error("verifier role cannot establish this evidence type");
    if (input.evidenceType === "implementation" && input.outcome !== "claimed")
      throw new Error("worker claims cannot establish trusted verification");
    if (input.evidenceType !== "implementation" && input.outcome === "claimed")
      throw new Error("trusted evidence must have a verification outcome");
    const dependencies = [...new Set(input.dependencies ?? [])];
    if (dependencies.length !== (input.dependencies ?? []).length)
      throw new Error("duplicate evidence dependency");
    const evidenceId = randomUUID(),
      now = this.clock();
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const head = this.db
        .prepare(
          "SELECT revision FROM task_revisions WHERE task_id=? AND repository_id=?",
        )
        .get(taskId, repositoryId) as { revision: string } | undefined;
      if (head?.revision !== revision)
        throw new Error("evidence revision is not the current task revision");
      if (
        !this.fenceAuthority.isCurrent(
          taskId,
          repositoryId,
          input.attempt,
          input.leaseFence,
        )
      )
        throw new Error("evidence lease fence is stale or unrecognized");
      const rows = dependencies.map((id) => {
        const row = this.db
          .prepare(
            "SELECT task_id,repository_id,revision,outcome,state,evidence_type FROM evidence WHERE evidence_id=?",
          )
          .get(id) as
          | {
              task_id: string;
              repository_id: string;
              revision: string;
              outcome: EvidenceOutcome;
              state: EvidenceState;
              evidence_type: EvidenceType;
            }
          | undefined;
        if (
          !row ||
          row.task_id !== taskId ||
          row.repository_id !== repositoryId ||
          row.revision !== revision ||
          row.state !== "current" ||
          row.outcome !== "passed"
        )
          throw new Error(
            "evidence dependency is missing, failed, stale, or revision-mismatched",
          );
        return row;
      });
      if (
        input.evidenceType === "authorization" &&
        !["review", "ci"].every((type) =>
          rows.some((row) => row.evidence_type === type),
        )
      )
        throw new Error(
          "merge authorization requires passed review and CI evidence for this revision",
        );
      if (input.evidenceType === "authorization")
        this.assertNoUnresolvedFailure(taskId, repositoryId, revision);
      if (input.evidenceType === "authorization" && input.outcome !== "passed")
        throw new Error(
          "merge authorization can only record a passed decision",
        );
      this.db
        .prepare(
          `INSERT INTO evidence(evidence_id,task_id,repository_id,revision,attempt,lease_fence,evidence_type,verifier_id,outcome,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,'current',?)`,
        )
        .run(
          evidenceId,
          taskId,
          repositoryId,
          revision,
          input.attempt,
          input.leaseFence,
          input.evidenceType,
          input.credential.verifierId,
          input.outcome,
          now,
        );
      const link = this.db.prepare(
        "INSERT INTO evidence_dependencies(evidence_id,depends_on) VALUES(?,?)",
      );
      for (const dependency of dependencies) link.run(evidenceId, dependency);
      this.event(
        evidenceId,
        taskId,
        repositoryId,
        "recorded",
        input.credential.verifierId,
      );
      this.verifyIntegrity();
      this.db.exec("COMMIT;");
      return {
        evidenceId,
        taskId,
        repositoryId,
        revision,
        attempt: input.attempt,
        leaseFence: input.leaseFence,
        evidenceType: input.evidenceType,
        verifierId: input.credential.verifierId,
        outcome: input.outcome,
        state: "current",
        dependencies,
        createdAt: now,
      };
    } catch (e) {
      this.db.exec("ROLLBACK;");
      throw e;
    }
  }
  private event(
    evidenceId: string,
    taskId: string,
    repositoryId: string,
    event: string,
    verifierId: string,
  ) {
    this.db
      .prepare(
        "INSERT INTO evidence_events(evidence_id,task_id,repository_id,event,verifier_id,at) VALUES(?,?,?,?,?,?)",
      )
      .run(evidenceId, taskId, repositoryId, event, verifierId, this.clock());
  }
  get(evidenceId: string): Evidence | null {
    const row = this.db
      .prepare(
        "SELECT evidence_id,task_id,repository_id,revision,attempt,lease_fence,evidence_type,verifier_id,outcome,state,created_at FROM evidence WHERE evidence_id=?",
      )
      .get(evidenceId) as
      | {
          evidence_id: string;
          task_id: string;
          repository_id: string;
          revision: string;
          attempt: number;
          lease_fence: number;
          evidence_type: EvidenceType;
          verifier_id: string;
          outcome: EvidenceOutcome;
          state: EvidenceState;
          created_at: number;
        }
      | undefined;
    if (!row) return null;
    const dependencies = (
      this.db
        .prepare(
          "SELECT depends_on FROM evidence_dependencies WHERE evidence_id=? ORDER BY depends_on",
        )
        .all(evidenceId) as { depends_on: string }[]
    ).map((x) => x.depends_on);
    return {
      evidenceId: row.evidence_id,
      taskId: row.task_id,
      repositoryId: row.repository_id,
      revision: row.revision,
      attempt: row.attempt,
      leaseFence: row.lease_fence,
      evidenceType: row.evidence_type,
      verifierId: row.verifier_id,
      outcome: row.outcome,
      state: row.state,
      dependencies,
      createdAt: row.created_at,
    };
  }
  /** Each verifier's latest result counts, so only that verifier can clear its own failure. */
  private assertNoUnresolvedFailure(
    taskId: string,
    repositoryId: string,
    revision: string,
  ) {
    const failed = this.db
      .prepare(
        `SELECT 1 AS found FROM evidence e WHERE task_id=? AND repository_id=? AND revision=? AND state='current' AND outcome='failed' AND evidence_type IN ('test','review','ci') AND NOT EXISTS (SELECT 1 FROM evidence n WHERE n.task_id=e.task_id AND n.repository_id=e.repository_id AND n.revision=e.revision AND n.evidence_type=e.evidence_type AND n.verifier_id=e.verifier_id AND n.state='current' AND n.rowid>e.rowid) LIMIT 1`,
      )
      .get(taskId, repositoryId, revision);
    if (failed)
      throw new Error("revision has an unresolved failed verification");
  }
  assertMergeAuthorized(
    taskId: string,
    repositoryId: string,
    revision: string,
  ): Evidence {
    taskId = identifier(taskId, "task identity");
    repositoryId = identifier(repositoryId, "repository identity");
    revision = gitRevision(revision);
    const head = this.db
      .prepare(
        "SELECT revision FROM task_revisions WHERE task_id=? AND repository_id=?",
      )
      .get(taskId, repositoryId) as { revision: string } | undefined;
    if (head?.revision !== revision)
      throw new Error("merge candidate is not the current task revision");
    this.assertNoUnresolvedFailure(taskId, repositoryId, revision);
    const row = this.db
      .prepare(
        `SELECT evidence_id FROM evidence WHERE task_id=? AND repository_id=? AND revision=? AND evidence_type='authorization' AND outcome='passed' AND state='current' ORDER BY created_at DESC LIMIT 1`,
      )
      .get(taskId, repositoryId, revision) as
      | { evidence_id: string }
      | undefined;
    if (!row)
      throw new Error("exact revision lacks current merge authorization");
    const evidence = this.get(row.evidence_id)!;
    const types = evidence.dependencies.map((id) => this.get(id)?.evidenceType);
    if (!types.includes("review") || !types.includes("ci"))
      throw new Error("merge authorization evidence is incomplete");
    return evidence;
  }
  events() {
    return this.db
      .prepare(
        "SELECT seq,evidence_id,task_id,repository_id,event,verifier_id,at FROM evidence_events ORDER BY seq",
      )
      .all();
  }
}
