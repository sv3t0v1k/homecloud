import { LibraryAccess } from "./library-access";

describe("adding files to an external library", () => {
  const policies = [
    { id: "archive", parentId: null, rule: { kind: "all" as const } },
    { id: "incoming", parentId: "archive", uploadUserIds: ["maria"] },
    { id: "nested", parentId: "incoming" },
    {
      id: "hidden",
      parentId: "archive",
      rule: { kind: "closed" as const },
      uploadUserIds: ["maria"],
    },
    {
      id: "replaced",
      parentId: "archive",
      suspended: true,
      uploadUserIds: ["maria"],
    },
  ];

  it("requires a specific user grant even if everyone can read", () => {
    const access = new LibraryAccess(policies);
    expect(access.canUpload("incoming", "maria")).toBe(true);
    expect(access.canUpload("incoming", "ivan")).toBe(false);
    expect(access.canUpload("incoming", null)).toBe(false);
    expect(access.canUpload("archive", "maria")).toBe(false);
  });

  it("inherits the nearest allowlist through multiple folder levels", () => {
    const access = new LibraryAccess([
      ...policies,
      { id: "level3", parentId: "nested" },
    ]);
    expect(access.canUpload("nested", "maria")).toBe(true);
    expect(access.canUpload("level3", "maria")).toBe(true);
    expect(access.canUpload("nested", "ivan")).toBe(false);
  });

  it("uses an explicitly empty list to close a branch without affecting siblings", () => {
    const access = new LibraryAccess([
      ...policies,
      { id: "closed", parentId: "incoming", uploadUserIds: [] },
      { id: "below", parentId: "closed" },
    ]);
    expect(access.canRead("closed", "maria")).toBe(true);
    expect(access.canUpload("closed", "maria")).toBe(false);
    expect(access.canUpload("below", "maria")).toBe(false);
    expect(access.canUpload("nested", "maria")).toBe(true);
  });

  it("replaces rather than merges a parent's grant, including below an explicit stop", () => {
    const access = new LibraryAccess([
      ...policies,
      { id: "override", parentId: "incoming", uploadUserIds: ["ivan"] },
      { id: "closed", parentId: "override", uploadUserIds: [] },
      { id: "exception", parentId: "closed", uploadUserIds: ["maria"] },
    ]);
    expect(access.canUpload("override", "maria")).toBe(false);
    expect(access.canUpload("override", "ivan")).toBe(true);
    expect(access.canUpload("exception", "maria")).toBe(true);
    expect(access.canUpload("exception", "ivan")).toBe(false);
  });

  it("never lets inherited upload rights bypass missing read access", () => {
    const access = new LibraryAccess([
      ...policies,
      {
        id: "read-restricted",
        parentId: "incoming",
        rule: { kind: "users", userIds: ["ivan"] },
      },
    ]);
    expect(access.canUpload("read-restricted", "maria")).toBe(false);
    expect(access.canUpload("read-restricted", "ivan")).toBe(false);
  });

  it("does not grant upload into closed, replaced or unknown folders", () => {
    const access = new LibraryAccess(policies);
    expect(access.canUpload("hidden", "maria")).toBe(false);
    expect(access.canUpload("replaced", "maria")).toBe(false);
    expect(access.canUpload("unknown", "maria")).toBe(false);
  });

  it("drops the grant when an admin removes it in the next policy snapshot", () => {
    const updated = policies.map((policy) =>
      policy.id === "incoming" ? { ...policy, uploadUserIds: [] } : policy,
    );
    expect(new LibraryAccess(policies).canUpload("incoming", "maria")).toBe(
      true,
    );
    expect(new LibraryAccess(updated).canUpload("incoming", "maria")).toBe(
      false,
    );
  });
});

describe("publication permission is separate from upload permission", () => {
  it("only lets specifically delegated readers publish guest links", () => {
    const access = new LibraryAccess([
      {
        id: "archive",
        parentId: null,
        rule: { kind: "all" },
        uploadUserIds: ["ivan"],
        publishUserIds: ["maria"],
      },
      { id: "children", parentId: "archive" },
      { id: "closed", parentId: "archive", publishUserIds: [] },
    ]);
    expect(access.canPublish("archive", "ivan")).toBe(false);
    expect(access.canPublish("children", "maria")).toBe(true);
    expect(access.canPublish("closed", "maria")).toBe(false);
    expect(access.canUpload("archive", "maria")).toBe(false);
  });
});
