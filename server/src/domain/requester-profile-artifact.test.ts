import { requesterProfileArtifactSchema, requesterProfileTicketFingerprint, ticketSchema, type RequesterProfileArtifact, type Ticket } from "./requester-profile-artifact.js";

const at = "2026-12-02T00:00:00Z";
const ref = (recordId = "record-1") => ({ baseId: "fixture-base", tableId: "fixture-table", recordId });
const ticket = () => ticketSchema.parse({
  ...ref("fixture-record"), title: "退款核对", detailDescription: "请核对金额。", solution: "已说明计算规则。",
  requesterPeople: [{ userId: "user-b", name: "B" }, { userId: "user-a", name: "A" }, { userId: "user-b", name: "renamed" }],
  responsible: "Support", ticketStatus: " In Progress ", priority: "High", businessLine: "Finance", issueType: "Bug",
  createdAt: "2026-12-01T09:00:00+08:00", closedAt: "2026-12-01T02:00:00Z", sourceUpdatedAt: "2026-12-01T03:00:00Z",
  syncedAt: at, stale: false, shadowAi: { status: "ok", snapshotVersion: 7 },
});
const artifact = (): RequesterProfileArtifact => ({
  schemaVersion: 1, generatedAt: at,
  profiles: [{
    subject: { baseId: "fixture-base", tableId: "fixture-table", userId: "user-a", name: "Requester A" },
    generatedAt: at, model: "fixture", methodVersion: "v3-draft",
    source: { label: "synthetic snapshot", observedAt: at, latestSyncedAt: at, limitations: [] },
    sources: [{ ref: ref(), fingerprint: "source-1" }, { ref: ref("record-2"), fingerprint: "source-2" }],
    claims: [{ id: "C1", kind: "communication", statement: "两次要求说明计算步骤", basis: "repeated", status: "supported", evidenceIds: ["E1", "E2"], counterEvidenceIds: [] }],
    evidence: [
      { id: "E1", ref: ref(), kind: "message", role: "requester", excerpt: "请给计算步骤", createdAt: at, messageId: "M1", version: "1", eventKey: "event-1" },
      { id: "E2", ref: ref("record-2"), kind: "message", role: "requester", excerpt: "请说明计算过程", createdAt: at, messageId: "M2", version: "1", eventKey: "event-2" },
    ], limitations: [],
  }],
});

describe("requester profile artifact boundary", () => {
  it("matches the DSH v1 fingerprint fixture and ignores display/sync changes", () => {
    const source = ticket();
    // Fixed by running the existing DSH consumer on this synthetic snapshot.
    const expected = "b4010b568efd7bd8c894d1c9d2ed933e82c97a782137f40d76e37f2de9b09d60";
    expect(requesterProfileTicketFingerprint(source)).toBe(expected);
    expect(requesterProfileTicketFingerprint({
      ...source, syncedAt: "2026-12-03T00:00:00Z", ticketStatus: "in progress", createdAt: "2026-12-01T01:00:00Z",
      requesterPeople: [{ userId: "user-a", name: "new name", avatarUrl: "https://example.test/a.png" }, { userId: "user-b", name: "B" }],
    })).toBe(expected);
  });

  it("invalidates semantic edits and active Shadow revisions", () => {
    const source = ticket();
    const hash = requesterProfileTicketFingerprint(source);
    for (const changed of [
      { ...source, detailDescription: "updated" }, { ...source, responsible: "other" }, { ...source, stale: true },
      { ...source, requesterPeople: [{ userId: "user-c", name: "C" }] },
      { ...source, shadowAi: { status: "ok", snapshotVersion: 8 } },
    ] satisfies Ticket[]) expect(requesterProfileTicketFingerprint(changed)).not.toBe(hash);
    expect(requesterProfileTicketFingerprint({ ...source, shadowAi: { status: "skipped", snapshotVersion: 8 } }))
      .toBe(requesterProfileTicketFingerprint({ ...source, shadowAi: undefined }));
  });

  it("requires valid dates and identities before source processing", () => {
    for (const key of ["createdAt", "closedAt", "sourceUpdatedAt", "syncedAt"]) {
      expect(ticketSchema.safeParse({ ...ticket(), [key]: "not-a-date" }).success).toBe(false);
    }
    expect(ticketSchema.safeParse({ ...ticket(), recordId: "" }).success).toBe(false);
    expect(ticketSchema.safeParse({ ...ticket(), requesterPeople: [{ name: "A", userId: "" }] }).success).toBe(false);
    expect(ticketSchema.parse({ ...ticket(), sourceMetadata: { retained: true } }).sourceMetadata).toEqual({ retained: true });
  });

  it("accepts the existing artifact v1 wire shape with optional scope", () => {
    const value = artifact();
    expect(requesterProfileArtifactSchema.parse(value)).toEqual(value);
    expect(requesterProfileArtifactSchema.parse(value).profiles[0].claims[0]).not.toHaveProperty("summary");
    value.profiles[0].claims[0].scope = "所提供的历史工单";
    expect(requesterProfileArtifactSchema.parse(value).profiles[0].claims[0].scope).toBe("所提供的历史工单");
  });

  it("requires independent ticket events for repeated observations", () => {
    const value = artifact();
    value.profiles[0].evidence[1].eventKey = "event-1";
    expect(requesterProfileArtifactSchema.safeParse(value).success).toBe(false);
    value.profiles[0].evidence[1].eventKey = "event-2";
    value.profiles[0].evidence.push({ ...value.profiles[0].evidence[0], id: "E3", eventKey: "different-event" });
    expect(requesterProfileArtifactSchema.safeParse(value).success).toBe(false);
  });

  it("rejects other-speaker attribution and invalid evidence references", () => {
    const value = artifact();
    value.profiles[0].evidence[0].role = "other";
    expect(requesterProfileArtifactSchema.safeParse(value).success).toBe(false);
    value.profiles[0].evidence[0].role = "requester";
    value.profiles[0].claims[0].evidenceIds.push("unknown");
    expect(requesterProfileArtifactSchema.safeParse(value).success).toBe(false);
  });

  it("keeps conflict and source-scope guards at the artifact boundary", () => {
    const value = artifact();
    value.profiles[0].claims[0].status = "conflicting";
    expect(requesterProfileArtifactSchema.safeParse(value).success).toBe(false);
    value.profiles[0].claims[0].status = "supported";
    value.profiles[0].sources[0].ref.baseId = "other-base";
    expect(requesterProfileArtifactSchema.safeParse(value).success).toBe(false);
    value.profiles[0].sources[0].ref.baseId = "fixture-base";
    value.profiles.push(structuredClone(value.profiles[0]));
    expect(requesterProfileArtifactSchema.safeParse(value).success).toBe(false);
  });
});

it("uses behavior and rejects personality in saved offline artifacts", () => {
  const value = artifact();
  value.profiles[0].claims[0].kind = "behavior";
  expect(requesterProfileArtifactSchema.parse(value).profiles[0].claims[0].kind).toBe("behavior");
  const legacy = { ...value, profiles: [{ ...value.profiles[0], claims: [{ ...value.profiles[0].claims[0], kind: "personality" }] }] };
  expect(requesterProfileArtifactSchema.safeParse(legacy).success).toBe(false);
});

it("preserves an optional summary in v1 artifacts with the original statement and evidence", () => {
  const value = artifact();
  value.profiles[0].claims[0].summary = "核对时要求计算步骤";
  const parsed = requesterProfileArtifactSchema.parse(value);
  expect(parsed.schemaVersion).toBe(1);
  expect(parsed.profiles[0].claims).toEqual(value.profiles[0].claims);
});
