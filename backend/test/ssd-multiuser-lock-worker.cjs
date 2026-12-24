// A real independent Linux open-file description. Only a disposable fixture
// can optionally terminate this worker's own PostgreSQL connection.
"use strict";
const native = require("../native/secure-fs.node");
const [root, session, slot] = process.argv.slice(2);
const anchor = native.root(root);
const rootFd = native.directory(anchor, ".");
native.lockShared(anchor, rootFd);
for (const name of [session, slot]) {
  const fd = native.directory(anchor, name);
  native.lockDirectory(anchor, name, fd);
}
(async () => {
  if (process.env.HOMECLOUD_MULTIUSER_DISPOSABLE_DB === "1") {
    const url = new URL(process.env.HOMECLOUD_TEST_DATABASE_URL);
    if (url.hostname !== "homecloud-stage24-db" || url.pathname !== "/stage24") throw Error("Disposable DB required");
    const { Client } = require("pg");
    const live = new Client({ connectionString: url.toString() });
    const controller = new Client({ connectionString: url.toString() });
    live.on("error", () => {});
    await live.connect(); await controller.connect();
    const lost = new Promise(resolve => live.once("end", resolve));
    const { rows } = await live.query("select pg_backend_pid() as pid");
    const terminated = await controller.query("select pg_terminate_backend($1) as ok", [rows[0].pid]);
    if (!terminated.rows[0].ok) throw Error("Could not terminate fixture's own connection");
    await lost; await controller.end();
  }
  process.send({ held: true });
  setInterval(() => {}, 60000);
})().catch(err => { process.stderr.write(String(err)); process.exitCode = 1; });
