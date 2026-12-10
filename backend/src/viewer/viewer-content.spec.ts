import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { inspectViewerContent } from "./viewer-content";

const pdfPrefix = "%PDF-1.7\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\n";
const pdfTail = "startxref\n9\n%%EOF\n";

describe("Viewer content identity", () => {
  let directory: string;
  let filename: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "homecloud-viewer-"));
    filename = path.join(directory, "document");
  });

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it("uses the descriptor signature and supports sparse files beyond 4 GiB", () => {
    fs.writeFileSync(filename, pdfPrefix + pdfTail);
    const size = 5 * 1024 ** 3;
    fs.truncateSync(filename, size);
    const writing = fs.openSync(filename, "r+");
    try {
      fs.writeSync(writing, pdfTail, size - pdfTail.length);
    } finally {
      fs.closeSync(writing);
    }
    const fd = fs.openSync(filename, "r");
    try {
      expect(inspectViewerContent(fd, null)).toMatchObject({
        mimeType: "application/pdf",
        size,
      });
      expect(inspectViewerContent(fd, "new-generation").identity)
        .not.toBe(inspectViewerContent(fd, null).identity);
    } finally {
      fs.closeSync(fd);
    }
  });

  it.each(["<svg xmlns='http://www.w3.org/2000/svg'/>", "<html>example</html>", "alert('JS')", "%PDF-1.7\ntruncated"])(
    "rejects active content regardless of claimed MIME: %s",
    (payload) => {
      fs.writeFileSync(filename, payload);
      const fd = fs.openSync(filename, "r");
      try {
        expect(() => inspectViewerContent(fd, null)).toThrow("Unsupported viewer format");
      } finally {
        fs.closeSync(fd);
      }
    },
  );

  it("changes identity when a same-size historical object is replaced", () => {
    fs.writeFileSync(filename, pdfPrefix + pdfTail);
    const original = fs.openSync(filename, "r");
    fs.renameSync(filename, filename + ".old");
    fs.writeFileSync(filename, pdfPrefix.replace("1.7", "1.6") + pdfTail);
    const replacement = fs.openSync(filename, "r");
    try {
      expect(inspectViewerContent(original, null).identity)
        .not.toBe(inspectViewerContent(replacement, null).identity);
    } finally {
      fs.closeSync(original);
      fs.closeSync(replacement);
    }
  });
});
