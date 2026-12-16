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

  it("never inherits upload rights to another folder", () => {
    const access = new LibraryAccess(policies);
    expect(access.canRead("nested", "maria")).toBe(true);
    expect(access.canUpload("nested", "maria")).toBe(false);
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
