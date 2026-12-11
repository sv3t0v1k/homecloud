import { BadRequestException, NotFoundException } from "@nestjs/common";
import * as fs from "node:fs";
import type { Writable } from "node:stream";
import { parseRangeHeader } from "./public-download-range";
import type {
  AuthorizedDownload, PublicArchiveAdmission, PublicDownloadRequest,
} from "./public-download-admission";

type FixtureFile = {
  id: number;
  name: string;
  mimeType: string;
  storagePath: string;
  isFolder: boolean;
};

type FixtureShare = { file: FixtureFile; password?: string };
type FixtureService = {
  findShareByToken(token: string): Promise<FixtureShare>;
  verifySharePassword(token: string, password: string): Promise<unknown>;
  resolveSharedFolderFile?(share: FixtureShare, fileId: number): Promise<FixtureFile>;
  incrementDownloadCount(token: string): Promise<unknown>;
  incrementFolderDownloadCount?(token: string, fileId: number): Promise<unknown>;
  listArchiveMembers?(share: FixtureShare): Promise<PublicArchiveAdmission["members"]>;
  incrementFolderArchiveDownloadCount?(token: string): Promise<unknown>;
  streamFolderArchive?(share: FixtureShare, destination: Writable): Promise<void>;
};

/** HTTP transport fixture. PostgreSQL admission is exercised separately against the real service. */
export function controllerDownloadFixture<T extends FixtureService>(
  service: T,
  resolvePath: (file: FixtureFile) => string = (file) => file.storagePath,
) {
  const archiveSources = new WeakMap<PublicArchiveAdmission, FixtureShare>();
  return Object.assign(service, {
    async admitPublicDownload(input: PublicDownloadRequest): Promise<AuthorizedDownload> {
      const { token, password, fileId, rangeHeader } = input;
      const share = await service.findShareByToken(token);
      if (share.password) {
        if (!password) throw new BadRequestException("Password is required");
        await service.verifySharePassword(token, password);
      }
      if (share.file.isFolder && fileId === undefined) {
        const members = await service.listArchiveMembers!(share);
        await service.incrementFolderArchiveDownloadCount!(token);
        const plan: PublicArchiveAdmission = {
          kind: "archive", name: `${share.file.name || "folder"}.zip`, members,
          release() {},
          async openFile() { throw new Error("Unused transport fixture method"); },
        };
        archiveSources.set(plan, share);
        return plan;
      }

      const file = share.file.isFolder
        ? await service.resolveSharedFolderFile!(share, fileId!)
        : share.file;
      if (fileId !== undefined && file.id !== fileId)
        throw new NotFoundException("Shared file not found");
      let fd: number | undefined;
      try {
        try {
          fd = fs.openSync(resolvePath(file), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
          if (!fs.fstatSync(fd).isFile()) throw new NotFoundException();
        } catch {
          throw new NotFoundException("File not found on storage");
        }
        const { size } = fs.fstatSync(fd);
        const range = parseRangeHeader(rangeHeader, size);
        if (range.type === "unsatisfiable") return { kind: "unsatisfiable", file, size };
        if (share.file.isFolder) await service.incrementFolderDownloadCount!(token, file.id);
        else await service.incrementDownloadCount(token);
        const admittedFd = fd;
        fd = undefined;
        return { kind: "file", file, fd: admittedFd, size, range };
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    },
    async streamAdmittedPublicArchive(plan: PublicArchiveAdmission, destination: Writable) {
      return service.streamFolderArchive!(archiveSources.get(plan)!, destination);
    },
  });
}
