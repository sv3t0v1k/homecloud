import {
  decideGuestLibraryAccess,
  type GuestLibraryLink,
  type GuestLibraryState,
} from "./library-guest-access";

const link: GuestLibraryLink = {
  sourceIdentity: "volume",
  folderIdentity: "root-generation",
  rootFolderId: "root",
  creatorId: "1",
  read: false,
  deposit: true,
  active: true,
  validUntilMs: 2000,
};
const state: GuestLibraryState = {
  sourceIdentity: "volume",
  folderIdentity: "root-generation",
  creatorMayPublish: true,
  verified: true,
  publisherReady: true,
};
function allowed(
  action: "read" | "deposit",
  folder = "root",
  patch: Partial<GuestLibraryLink> = {},
  status: Partial<GuestLibraryState> = {},
  readInScope = false,
) {
  return decideGuestLibraryAccess(
    { ...link, ...patch },
    { ...state, ...status },
    {
      action,
      folderId: folder,
      nowMs: 1000,
      readInScope,
    },
  );
}

describe("guest links to an external folder", () => {
  it("allows deposit without account but not reading, even if the root is selected", () => {
    expect(allowed("deposit")).toBe(true);
    expect(allowed("read", "root", {}, {}, true)).toBe(false);
  });

  it("allows separately granted reading without also allowing deposits", () => {
    expect(
      allowed("read", "root", { read: true, deposit: false }, {}, true),
    ).toBe(true);
    expect(allowed("deposit", "root", { read: true, deposit: false })).toBe(
      false,
    );
  });

  it("permits both modes independently without widening the deposit destination", () => {
    expect(allowed("read", "child", { read: true }, {}, true)).toBe(true);
    expect(allowed("read", "child", { read: true })).toBe(false);
    expect(allowed("deposit", "root", { read: true })).toBe(true);
    expect(allowed("deposit", "child", { read: true }, {}, true)).toBe(false);
  });

  it("rejects links after expiry, revocation or loss of the right to publish", () => {
    expect(allowed("deposit", "root", { validUntilMs: 1000 })).toBe(false);
    expect(allowed("deposit", "root", { active: false })).toBe(false);
    expect(allowed("deposit", "root", {}, { creatorMayPublish: false })).toBe(
      false,
    );
  });

  it("cannot use an unverified, offline, replaced or read-only destination to deposit", () => {
    expect(allowed("deposit", "root", {}, { verified: false })).toBe(false);
    expect(
      allowed("deposit", "root", {}, { sourceIdentity: "replacement" }),
    ).toBe(false);
    expect(
      allowed("deposit", "root", {}, { folderIdentity: "replacement" }),
    ).toBe(false);
    expect(allowed("deposit", "root", {}, { publisherReady: false })).toBe(
      false,
    );
  });
});
