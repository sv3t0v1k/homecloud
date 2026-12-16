import { LibraryAccess } from "./library-access";

describe("external library folder access", () => {
  const ordinaryTree = () =>
    new LibraryAccess([
      { id: "archive", parentId: null, rule: { kind: "all" } },
      { id: "photos", parentId: "archive" },
      {
        id: "contracts",
        parentId: "archive",
        rule: { kind: "users", userIds: ["maria"] },
      },
      { id: "2026", parentId: "contracts" },
      { id: "drafts", parentId: "archive", rule: { kind: "closed" } },
    ]);

  it("defaults to closed without an explicit rule", () => {
    const access = new LibraryAccess([{ id: "root", parentId: null }]);
    expect(access.canRead("root", "ivan")).toBe(false);
    expect(access.entryPoints("ivan")).toEqual([]);
  });

  it("never gives anonymous users access", () => {
    expect(ordinaryTree().canRead("archive", null)).toBe(false);
  });

  it("lets a private rule override an open parent without exposing private sibling IDs", () => {
    const access = ordinaryTree();
    expect(access.visibleChildren("archive", "ivan")).toEqual(["photos"]);
    expect(access.visibleChildren("archive", "maria")).toEqual([
      "photos",
      "contracts",
    ]);
    expect(access.canRead("2026", "maria")).toBe(true);
    expect(access.canRead("2026", "ivan")).toBe(false);
  });

  it("surfaces an explicitly allowed folder without disclosing inaccessible ancestors", () => {
    const access = new LibraryAccess([
      { id: "private", parentId: null },
      { id: "neighbor", parentId: "private" },
      {
        id: "selected",
        parentId: "private",
        rule: { kind: "users", userIds: ["maria"] },
      },
      { id: "child", parentId: "selected" },
    ]);
    expect(access.entryPoints("maria")).toEqual(["selected"]);
    expect(access.visibleChildren("private", "maria")).toEqual([]);
    expect(access.visibleChildren("selected", "maria")).toEqual(["child"]);
    expect(access.entryPoints("ivan")).toEqual([]);
  });

  it("holds the entire branch closed when a folder binding needs administrator review", () => {
    const access = new LibraryAccess([
      { id: "root", parentId: null, rule: { kind: "all" } },
      { id: "pending", parentId: "root", suspended: true },
      { id: "child", parentId: "pending", rule: { kind: "all" } },
    ]);
    expect(access.visibleChildren("root", "maria")).toEqual([]);
    expect(access.canRead("child", "maria")).toBe(false);
    expect(access.entryPoints("maria")).toEqual(["root"]);
  });

  it("rejects incomplete or inconsistent snapshots", () => {
    expect(
      () => new LibraryAccess([{ id: "orphan", parentId: "missing" }]),
    ).toThrow();
    expect(
      () =>
        new LibraryAccess([
          { id: "a", parentId: "b" },
          { id: "b", parentId: "a" },
        ]),
    ).toThrow();
    expect(
      () =>
        new LibraryAccess([
          { id: "same", parentId: null },
          { id: "same", parentId: null },
        ]),
    ).toThrow();
  });
});
