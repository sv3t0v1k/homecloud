import {
  collectExternalUpload,
  type UploadStage,
} from "./library-publish-stream";

function stage() {
  const values: string[] = [];
  const target: UploadStage = {
    async append(chunk) {
      values.push(chunk.toString("utf8"));
    },
  };
  return { target, values };
}
async function* bytes(...pieces: string[]) {
  for (const piece of pieces) yield Buffer.from(piece);
}

describe("bounded external file staging", () => {
  it("writes chunks and returns a receipt only for the exact declared byte count", async () => {
    const data = stage();
    const result = await collectExternalUpload(
      bytes("he", "llo"),
      data.target,
      5,
    );
    expect(data.values).toEqual(["he", "llo"]);
    expect(result).toEqual({
      bytes: 5,
      sha256:
        "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    });
  });

  it("rejects short and oversized bodies before publication", async () => {
    await expect(
      collectExternalUpload(bytes("ab"), stage().target, 3),
    ).rejects.toThrow("ended early");
    const large = stage();
    await expect(
      collectExternalUpload(bytes("a", "bc"), large.target, 2),
    ).rejects.toThrow("exceeded");
    expect(large.values).toEqual(["a"]);
  });

  it("does not append after cancellation", async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const data = stage();
    await expect(
      collectExternalUpload(bytes("x"), data.target, 1, cancelled.signal),
    ).rejects.toHaveProperty("name", "AbortError");
    expect(data.values).toEqual([]);
  });
});
