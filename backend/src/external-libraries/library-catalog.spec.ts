import { parseExternalSources } from "./library-catalog";

const entry = {
  key: "archive",
  root: "/external-libraries/archive",
  source: "/dev/sdb1",
  filesystemRoot: "/",
  filesystemType: "ext4",
  device: "2050",
  inode: "2",
  birthtimeNs: "1790000000000000000",
};

describe("operator enrollment of external libraries", () => {
  it("keeps the feature unavailable unless an operator configures a source", () => {
    expect(parseExternalSources(undefined).size).toBe(0);
  });

  it("returns an immutable-by-copy enrollment with an exact source identity", () => {
    const first = parseExternalSources(JSON.stringify([entry])).get("archive");
    expect(first?.binding.root).toBe("/external-libraries/archive");
    expect(first?.binding.rootIdentity.birthtimeNs).toBe(1790000000000000000n);
    const later = parseExternalSources(
      JSON.stringify([{ ...entry, birthtimeNs: "1790000000000000001" }]),
    ).get("archive");
    expect(first?.identity).not.toBe(later?.identity);
  });

  it("can enroll XFS when the real mount and inode identity are available", () => {
    const source = parseExternalSources(
      JSON.stringify([{ ...entry, filesystemType: "xfs" }]),
    ).get("archive");
    expect(source?.binding.expectedMount.filesystemType).toBe("xfs");
  });

  it.each(
    [
      [{ ...entry, root: "/storage" }],
      [{ ...entry, filesystemType: "nfs" }],
      [{ ...entry, device: "unavailable" }],
      [{ ...entry, source: "/dev/sdb1", extra: true }],
      [entry, entry],
    ].map((value) => ({ value })),
  )("rejects malformed, overlapping or unsupported enrollment", ({ value }) => {
    expect(() => parseExternalSources(JSON.stringify(value))).toThrow(
      "HOMECLOUD_EXTERNAL_LIBRARY_SOURCES",
    );
  });
});
