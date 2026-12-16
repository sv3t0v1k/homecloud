import { LibraryDownloadTickets } from "./library-download-ticket";

const actor = { userId: 7, email: "private@example.test", sessionVersion: "1" };

describe("external library browser download ticket", () => {
  it("binds browser handoff to a cookie and only consumes once", () => {
    const tickets = new LibraryDownloadTickets();
    const issued = tickets.issue(actor, "library", "file", 1000);
    expect(tickets.take(issued.id, undefined, true, 1001)).toBeUndefined();
    expect(tickets.take(issued.id, issued.secret, false, 1001)).toMatchObject({
      library: "library",
      file: "file",
    });
    expect(tickets.take(issued.id, issued.secret, true, 1001)).toMatchObject({
      actor,
    });
    expect(tickets.take(issued.id, issued.secret, true, 1001)).toBeUndefined();
  });

  it("rejects expired or unrelated secrets", () => {
    const tickets = new LibraryDownloadTickets();
    const first = tickets.issue(actor, "library", "file", 1000);
    const second = tickets.issue(actor, "library", "other", 1000);
    expect(tickets.take(first.id, second.secret, true, 1001)).toBeUndefined();
    expect(tickets.take(first.id, first.secret, true, 91_000)).toBeUndefined();
  });
});
