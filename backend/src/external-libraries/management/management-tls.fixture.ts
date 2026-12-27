import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, X509Certificate } from "node:crypto";
import { createServer, type ServerOptions } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  ManagementAuthorityClient,
  type ManagementProfile,
  type ManagementTlsMaterial,
} from "./management-client";

export function makeManagementTlsFixture() {
  const dir = mkdtempSync(join(tmpdir(), "hc-management-tls-"));
  function openssl(...args: string[]) {
    execFileSync("openssl", args, {
      cwd: dir,
      stdio: "ignore",
      timeout: 20_000,
    });
  }
  const pem = (file: string) => readFileSync(join(dir, file));
  try {
    openssl(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-sha256",
      "-days",
      "2",
      "-subj",
      "/CN=HomeCloud fixture CA",
      "-keyout",
      "ca.key",
      "-out",
      "ca.pem",
    );
    function sign(name: string, ext: string) {
      openssl(
        "req",
        "-new",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-sha256",
        "-subj",
        "/CN=" + name,
        "-keyout",
        name + ".key",
        "-out",
        name + ".csr",
      );
      writeFileSync(join(dir, name + ".ext"), ext);
      openssl(
        "x509",
        "-req",
        "-in",
        name + ".csr",
        "-CA",
        "ca.pem",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-out",
        name + ".pem",
        "-days",
        "2",
        "-sha256",
        "-extfile",
        name + ".ext",
      );
    }
    sign(
      "server",
      "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n",
    );
    sign(
      "wrong-host",
      "subjectAltName=DNS:wrong.invalid\nextendedKeyUsage=serverAuth\n",
    );
    sign("client", "extendedKeyUsage=clientAuth\n");
    openssl(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-sha256",
      "-days",
      "2",
      "-subj",
      "/CN=Unrelated fixture CA",
      "-keyout",
      "other.key",
      "-out",
      "other.pem",
    );
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  const material: ManagementTlsMaterial = {
    ca: pem("ca.pem"),
    certificate: pem("client.pem"),
    key: pem("client.key"),
  };
  const servers: ReturnType<typeof createServer>[] = [];
  return {
    material,
    otherCa: pem("other.pem"),
    async listen(
      handler: (req: IncomingMessage, res: ServerResponse) => void,
      name = "server",
      options: ServerOptions = {},
    ) {
      const cert = pem(name + ".pem");
      const server = createServer(
        {
          key: pem(name + ".key"),
          cert,
          ca: material.ca,
          requestCert: true,
          rejectUnauthorized: true,
          minVersion: "TLSv1.3",
          maxVersion: "TLSv1.3",
          ...options,
        },
        handler,
      );
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const port = (server.address() as AddressInfo).port;
      const pin = createHash("sha256")
        .update(new X509Certificate(cert).raw)
        .digest("hex");
      return {
        port,
        pin,
        client(
          sourceIdentity: string,
          override: Partial<ManagementProfile> = {},
          tls = material,
        ) {
          return new ManagementAuthorityClient(
            {
              sourceIdentity,
              host: "127.0.0.1",
              port,
              serverCertificateSha256: pin,
              ...override,
            },
            tls,
          );
        },
      };
    },
    async close() {
      for (const server of servers)
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function readFixtureJson(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
    string,
    unknown
  >;
}
export function fixtureReply(
  res: ServerResponse,
  value: unknown,
  status = 200,
) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": body.length,
    Connection: "close",
  });
  res.end(body);
}
