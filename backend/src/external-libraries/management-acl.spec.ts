import { LibraryAccess } from "./library-access";

describe("separate management ACL", () => {
  it("is default-deny and does not inherit read/upload/publish implicitly", () => {
    const existing = new LibraryAccess([
      {
        id: "r",
        parentId: null,
        rule: { kind: "all" },
        uploadUserIds: ["1"],
        publishUserIds: ["1"],
      },
    ]);
    expect(existing.canManage("r", "1")).toBe(false);
    expect(existing.canManage("r", null)).toBe(false);
  });
  it("requires read on every folder and does not cross suspended or closed subtree", () => {
    const a = new LibraryAccess([
      { id: "r", parentId: null, rule: { kind: "all" }, manageUserIds: ["1"] },
      { id: "a", parentId: "r" },
      { id: "b", parentId: "a", rule: { kind: "closed" } },
      { id: "c", parentId: "r", manageUserIds: [] },
      { id: "d", parentId: "r", suspended: true },
    ]);
    expect(a.canManage("a", "1")).toBe(true);
    expect(a.canManage("b", "1")).toBe(false);
    expect(a.canManage("c", "1")).toBe(false);
    expect(a.canManage("d", "1")).toBe(false);
    expect(a.canManageSubtree("a", "r", "1")).toBe(false);
  });
  it("allows same-policy subtree moves only, denying policy widening for other users", () => {
    const a = new LibraryAccess([
      { id: "r", parentId: null, rule: { kind: "all" }, manageUserIds: ["1"] },
      { id: "private", parentId: "r", rule: { kind: "users", userIds: ["1"] } },
      { id: "a", parentId: "private" },
      { id: "public", parentId: "r" },
      { id: "b", parentId: "public" },
    ]);
    expect(a.canManageSubtree("a", "public", "1")).toBe(false);
    expect(a.canManageSubtree("b", "public", "1")).toBe(true);
    expect(a.canManageSubtree("b", "b", "1")).toBe(false);
  });
});
