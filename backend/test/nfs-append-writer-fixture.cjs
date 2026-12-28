"use strict";
// Non-shipping synthetic local-FS facade: NOT a Linux/NFS/native-identity
// test. It exists solely to exercise the exact compiled child, independent
// supervisor and byte-stream protocol against deterministic temporary files.
const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const base = path.join(__dirname, "../dist/external-libraries/nfs-append");
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
function root(d) {
  if (
    typeof d !== "string" ||
    !/^\/tmp\/hc-nfs-writer-[A-Za-z0-9]+$/.test(d) ||
    !fs.lstatSync(d).isDirectory()
  )
    throw Error("fixture root");
  return d;
}
function handle(s) {
  return sha(String(s.dev) + ":" + String(s.ino));
}
function initialize(d) {
  root(d);
  const result = [];
  for (const [index, key] of ["alpha", "beta"].entries()) {
    const dir = path.join(d, key),
      marker = path.join(dir, ".homecloud-nfs-source"),
      stage = path.join(dir, ".homecloud-nfs-staging"),
      upload = path.join(dir, "inbox");
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(marker, "fixture:" + key, { flag: "wx", mode: 0o600 });
    fs.mkdirSync(stage, { mode: 0o700 });
    fs.mkdirSync(upload, { mode: 0o700 });
    const h = (f) => handle(fs.statSync(f, { bigint: true }));
    result.push({
      version: 3,
      kind: "nfs4-appendonly",
      key,
      server: "10.77.0." + (index + 1),
      exportPath: "/",
      filesystemRoot: "/",
      minor: 2,
      security: "sys",
      rootHandleSha256: h(dir),
      markerHandleSha256: h(marker),
      markerSha256: sha(fs.readFileSync(marker)),
      stagingHandleSha256: h(stage),
      uploadDirectory: "inbox",
      uploadHandleSha256: h(upload),
    });
  }
  fs.writeFileSync(path.join(d, "profiles.json"), JSON.stringify(result), {
    flag: "wx",
  });
  return result;
}
function fakeIo(d, rows) {
  const fds = new Map(),
    pause = new Int32Array(new SharedArrayBuffer(4));
  const paths = new Map(
    rows.map((p, i) => [
      "/external-libraries-rw/" + p.key + "/export",
      { p, b: path.join(d, p.key), id: String(700 + i), minor: String(52 + i) },
    ]),
  );
  function add(file, flags, k, mode) {
    const fd = fs.openSync(file, flags, mode);
    fds.set(fd, { file, k });
    return fd;
  }
  function rec(fd) {
    const r = fds.get(fd);
    if (!r) throw Error();
    return r;
  }
  function name(fd, n) {
    if (
      typeof n !== "string" ||
      n === "." ||
      n === ".." ||
      n.includes("/") ||
      !n.length
    )
      throw Error();
    return path.join(rec(fd).file, n);
  }
  return {
    readMountInfo: () =>
      [...paths]
        .map(
          ([target, { p, id, minor }]) =>
            id +
            " 1 0:" +
            minor +
            " / " +
            target +
            " rw,nosuid,nodev,noexec - nfs4 " +
            p.server +
            ":/ rw,vers=4.2,proto=tcp,hard,sec=sys,addr=" +
            p.server +
            ",lookupcache=none",
        )
        .join("\n") + "\n",
    openRoot(k) {
      const a = paths.get(k);
      if (!a) throw Error();
      return add(a.b, "r", k);
    },
    openDirectory(fd, n) {
      return add(name(fd, n), "r", rec(fd).k);
    },
    openFile(fd, n) {
      try {
        return add(name(fd, n), "r", rec(fd).k);
      } catch (e) {
        if (e.code === "ENOENT") return null;
        throw e;
      }
    },
    snapshot(fd) {
      const a = paths.get(rec(fd).k),
        s = fs.fstatSync(fd, { bigint: true });
      return {
        type: s.isDirectory() ? "directory" : "file",
        handleSha256: handle(s),
        uid: 1001,
        gid: 65533,
        mode: Number(s.mode),
        size: String(s.size),
        nlink: Number(s.nlink),
        mtime:
          String(s.mtimeNs / 1000000000n) +
          ":" +
          String(s.mtimeNs % 1000000000n),
        ctime:
          String(s.ctimeNs / 1000000000n) +
          ":" +
          String(s.ctimeNs % 1000000000n),
        mountId: a.id,
        devMajor: "0",
        devMinor: a.minor,
      };
    },
    createStage(fd, n) {
      const f = add(name(fd, n), "wx+", rec(fd).k, 0o600),
        gate = path.join(d, "hold-" + n);
      if (fs.existsSync(gate)) {
        fs.writeFileSync(path.join(d, "entered-" + n), "entered");
        while (fs.existsSync(gate)) Atomics.wait(pause, 0, 0, 10);
      }
      return f;
    },
    openCaptureStage(parent, n, expected) {
      const fd = add(name(parent, n), "r+", rec(parent).k);
      if (handle(fs.fstatSync(fd,{bigint:true})) !== expected) {
        fs.closeSync(fd);
        fds.delete(fd);
        throw Error("wrong stage");
      }
      return fd;
    },
    allocateCapture(parent,n,fd,size) {
      if (handle(fs.statSync(name(parent,n),{bigint:true})) !== handle(fs.fstatSync(fd,{bigint:true}))) throw Error("wrong stage");
      fs.ftruncateSync(fd,size);
      fs.fsyncSync(fd);
    },
    writeCapturePart(parent,n,fd,size,offset,bytes) {
      if (handle(fs.statSync(name(parent,n),{bigint:true})) !== handle(fs.fstatSync(fd,{bigint:true})) || fs.fstatSync(fd).size !== size) throw Error("wrong stage");
      let at = 0;
      while(at < bytes.length) {
        const written=fs.writeSync(fd,bytes,at,bytes.length-at,offset+at);
        if (!written) throw Error();
        at+=written;
      }
      fs.fsyncSync(fd);
    },
    cancelCaptureStage(parent,n,fd) {
      const a=fs.fstatSync(fd,{bigint:true});
      if(a.nlink!==1n || handle(fs.statSync(name(parent,n),{bigint:true}))!==handle(a))throw Error("wrong stage");
      fs.unlinkSync(name(parent,n));
    },
    read(fd, at, n) {
      const b = Buffer.alloc(n);
      let i = 0;
      while (i < n) {
        const m = fs.readSync(fd, b, i, n - i, at + i);
        if (!m) throw Error();
        i += m;
      }
      return b;
    },
    write(fd, b) {
      let i = 0;
      while (i < b.length) {
        const n = fs.writeSync(fd, b, i, b.length - i, null);
        if (!n) throw Error();
        i += n;
      }
    },
    sync: fs.fsyncSync,
    linkFile(fd, dst, n) {
      try {
        fs.linkSync(rec(fd).file, name(dst, n));
        return "linked";
      } catch (e) {
        if (e.code === "EEXIST") return "exists";
        throw e;
      }
    },
    unlinkOwnStage(stage, n, file, final) {
      const target = name(stage, n);
      const h = handle(fs.statSync(target, { bigint: true }));
      if (
        h !== handle(fs.fstatSync(file, { bigint: true })) ||
        h !== handle(fs.fstatSync(final, { bigint: true }))
      )
        throw Error();
      fs.unlinkSync(target);
    },
    unlinkConflictStage(stage,n,file,target,finalName,foreign) {
      const stagePath=name(stage,n), finalPath=name(target,finalName);
      const local=fs.fstatSync(file,{bigint:true}), other=fs.fstatSync(foreign,{bigint:true});
      if(local.nlink!==1n||handle(local)===handle(other)||
        handle(fs.statSync(stagePath,{bigint:true}))!==handle(local)||
        handle(fs.statSync(finalPath,{bigint:true}))!==handle(other))throw Error();
      fs.unlinkSync(stagePath);
    },
    close(fd) {
      fs.closeSync(fd);
      fds.delete(fd);
    },
  };
}
if (require.main === module) {
  const [, , mode, dir] = process.argv;
  root(dir);
  const rows = JSON.parse(
    fs.readFileSync(path.join(dir, "profiles.json"), "utf8"),
  );
  if (mode === "server") {
    const { createWriterServer } = require(
        base + "/nfs-append-writer-server.js",
      ),
      { enrolledSources } = require(base + "/nfs-append-writer-wire.js");
    const sources = enrolledSources(JSON.stringify(rows));
    const { parseCaptureEnrollment } = require(base + "/nfs-append-capture-wire.js");
    const captures = new Map(Array.from(sources, ([id, {source}]) => [id, parseCaptureEnrollment(source, {
      protocol: "append-resumable-v1",
      sourceIdentity:id,
      rootHandleSha256:source.rootHandleSha256,
      markerHandleSha256:source.markerHandleSha256,
      markerSha256:source.markerSha256,
      stagingHandleSha256:source.stagingHandleSha256,
      uploadHandleSha256:source.uploadHandleSha256,
    })]));
    const server = createWriterServer(
      sources,
      { file: process.execPath, args: [__filename, "child", dir] },
      { handshakeMs: 3000, idleMs: 2200, totalMs: 7000 },
      { sources: captures, program: { file: process.execPath, args: [__filename, "capture-child", dir] } },
    );
    server.listen(path.join(dir, "writer.sock"), () => process.send?.("ready"));
    process.on("message", (m) => {
      if (m === "stop")
        server.close(() => {
          process.disconnect();
        });
    });
  } else if (mode === "child" || mode === "capture-child") {
    try {
      const run = mode === "child"
        ? require(base + "/nfs-append-child-entry.js").executeAppendChild
        : require(base + "/nfs-append-capture-child-entry.js").executeCaptureChild;
      const r = run(
        fakeIo(dir, rows),
        (b, at, n) => fs.readSync(0, b, at, n, null),
      );
      fs.writeFileSync(1, JSON.stringify(r));
    } catch {
      process.exitCode = 1;
    }
  } else throw Error("mode");
}
module.exports = { initialize };
