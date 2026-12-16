import { parseExternalSources } from "./library-catalog";

const entry = {
  key: "archive",
  root: "/external-libraries/archive",
  source: "/dev/sdb1",
  filesystemRoot: "/",
  filesystemType: "ext4",
  filesystemUuid: "00000000-0000-0000-0000-000000000001",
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

  it("preserves enrollment on the same filesystem when Linux renumbers the device", () => {
    const uuid = "00000000-0000-0000-0000-000000000001";
    const enrolled = (filesystemUuid: string, device: string, source: string) =>
      parseExternalSources(
        JSON.stringify([{ ...entry, filesystemUuid, device, source }]),
      ).get("archive");
    const first = enrolled(uuid, "2050", "/dev/sdb1");
    const rebooted = enrolled(uuid, "2066", "/dev/sdc1");
    expect(first?.identity).toBe(rebooted?.identity);
    expect(rebooted?.binding.rootIdentity.dev).toBe(2066n);
    expect(rebooted?.binding.expectedMount.source).toBe("/dev/sdc1");
    expect(rebooted?.identity).not.toBe(
      enrolled("00000000-0000-0000-0000-000000000002", "2066", "/dev/sdc1")
        ?.identity,
    );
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
      [{ ...entry, filesystemUuid: "not-a-uuid" }],
      [{ ...entry, source: "/dev/sdb1", extra: true }],
      [entry, entry],
    ].map((value) => ({ value })),
  )("rejects malformed, overlapping or unsupported enrollment", ({ value }) => {
    expect(() => parseExternalSources(JSON.stringify(value))).toThrow(
      "HOMECLOUD_EXTERNAL_LIBRARY_SOURCES",
    );
  });
});
