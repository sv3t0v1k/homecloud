import { hashNfsHandle } from "../nfs/nfs-native-port";
import { openObservedCaptureStage } from "./nfs-append-native-port";

const raw = Buffer.from([1, 2, 3, 4]);
const expected = hashNfsHandle(12, raw);
const name = "hc-0123456789abcdef0123456789abcdef";
function fixture() {
  const events: string[] = [];
  const native = {
    openEntry: (
      _parent: number,
      _name: string,
      _directory: boolean,
    ): number | null => {
      events.push("observe");
      return 9;
    },
    snapshot: (_fd: number) => ({ handleType: 12, handle: raw }),
    openCaptureStage: (
      _parent: number,
      _name: string,
      type: number,
      handle: Buffer,
    ) => {
      events.push("open-rw");
      expect(type).toBe(12);
      expect(handle).toEqual(raw);
      return 10;
    },
  };
  return {
    native,
    events,
    close: (fd: number) => {
      events.push(`close:${fd}`);
    },
  };
}
describe("capture native IO FH observation", () => {
  it("opens writable only after matching the journal hash and closes read anchor", () => {
    const f = fixture();
    expect(openObservedCaptureStage(f.native, f.close, 8, name, expected)).toBe(
      10,
    );
    expect(f.events).toEqual(["observe", "open-rw", "close:9"]);
  });
  it("does not request write on foreign handle", () => {
    const f = fixture();
    expect(() =>
      openObservedCaptureStage(f.native, f.close, 8, name, "0".repeat(64)),
    ).toThrow();
    expect(f.events).toEqual(["observe", "close:9"]);
  });
  it("closes read anchor if native re-open rejects renamed stage", () => {
    const f = fixture();
    f.native.openCaptureStage = () => {
      throw Error("replaced");
    };
    expect(() =>
      openObservedCaptureStage(f.native, f.close, 8, name, expected),
    ).toThrow();
    expect(f.events).toEqual(["observe", "close:9"]);
  });
  it("fails closed and closes writable FD if its handle is not the observed handle", () => {
    const f = fixture();
    f.native.snapshot = (fd) =>
      fd === 10
        ? { handleType: 12, handle: Buffer.from([5]) }
        : { handleType: 12, handle: raw };
    expect(() =>
      openObservedCaptureStage(f.native, f.close, 8, name, expected),
    ).toThrow();
    expect(f.events).toEqual(["observe", "open-rw", "close:10", "close:9"]);
  });
});
