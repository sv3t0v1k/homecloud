import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { Readable } from "stream";
import { ssdUploadBinding } from "./ssd-upload-binding";
import { SSD_UPLOAD_WORKSPACE } from "../entities/upload-workspace.entity";
import { ApprovedRoot, legacyBinding, linuxMountIdentity } from "./storage-mount-registry";
import { LEGACY_STORAGE_ID } from "./storage-mount-registry";
import { FilePlacement, StorageRegistry } from "./storage-placement";
import { SecureFilesystem } from "../uploads/secure-filesystem";
import { openPinnedStorageFile } from "./storage-secure-read";
import type {
  PreviewIoAuthority,
  PreviewIoInput,
  PreviewIoResult,
  ViewerProbe,
  ViewerProbeInput,
  ViewerProbeResult,
} from "./preview-io-contract";
import {
  PreviewIoFile,
  PreviewIoSnapshot,
  previewIoInput,
  previewIoSnapshot,
} from "./preview-io-result";
import { Worker } from "node:worker_threads";
import { PreviewIoLane } from "../previews/preview-io-lane";

@Injectable()
export class StorageService implements OnModuleDestroy {
  private readonly logger = new Logger(StorageService.name);
  private readonly storagePath: string;
  private readonly tempPath: string;
  private readonly registry: StorageRegistry;
  private readonly ssdBinding: ApprovedRoot | undefined;
  private readonly secureReadBoundary?: SecureFilesystem;
  private readonly secureReadIdentity?: { dev: number; ino: number };
  private activeSecureCopies = 0;
  private previewIo?: PreviewIoLane<PreviewIoInput, PreviewIoResult>;
  private viewerIo?: PreviewIoLane<ViewerProbeInput, ViewerProbeResult>;
  private previewIoShutdown?: Promise<void>;
  private storageClosing = false;

  constructor(private configService: ConfigService) {
    this.storagePath = configService.get("STORAGE_PATH") || "/storage";
    this.tempPath = path.join(this.storagePath, ".tmp");
    const production = configService.get("NODE_ENV") === "production";
    this.ssdBinding = ssdUploadBinding(configService, this.storagePath);
    this.registry = new StorageRegistry(this.storagePath, production, [
      legacyBinding(this.storagePath, production),
      ...(this.ssdBinding ? [this.ssdBinding] : []),
    ]);
    try {
      this.ensureDirectories();

      if (process.platform === "linux") {
        // Acquire the root capability once, before accepting read requests.
        const root = this.registry.mounts.assertAccess(LEGACY_STORAGE_ID).root;
        const expected = fs.lstatSync(root);

        const boundary = new SecureFilesystem(root, expected);

        try {
          // Revalidate the registry's original mount pin after acquiring
          // the native descriptor. A swap during acquisition fails closed.
          this.registry.mounts.assertAccess(LEGACY_STORAGE_ID);
        } catch (error) {
          boundary.close();
          throw error;
        }

        this.secureReadBoundary = boundary;
        this.secureReadIdentity = {
          dev: expected.dev,
          ino: expected.ino,
        };
      }
      this.pinConfiguredSsdAtStartup();
    } catch (error) {
      try {
        this.secureReadBoundary?.close();
      } finally {
        this.registry.close();
      }
      throw error;
    }
  }

  onModuleDestroy(): void | Promise<void> {
    if (this.previewIoShutdown) return this.previewIoShutdown;
    if (this.storageClosing) return;

    this.storageClosing = true;

    const closeAuthority = () => {
      try {
        this.secureReadBoundary?.close();
      } finally {
        this.registry.close();
      }
    };

    if (this.previewIo || this.viewerIo) {
      this.previewIoShutdown = Promise.all([this.previewIo?.close(), this.viewerIo?.close()])
        .then(closeAuthority);

      return this.previewIoShutdown;
    }

    closeAuthority();
  }

  private ensureDirectories() {
    const diagnostic = this.registry.mounts.inspect(LEGACY_STORAGE_ID, true);
    if (!diagnostic.capabilities.write)
      throw new Error(
        `Storage unavailable: ${diagnostic.state}/${diagnostic.reason}`,
      );
    this.registry.assertTemporaryPath(this.tempPath);
    const root = fs.lstatSync(this.storagePath);
    if (!root.isDirectory() || root.isSymbolicLink())
      throw new Error("Invalid storage root");
    if (
      fs.existsSync(this.tempPath) &&
      !fs.lstatSync(this.tempPath).isDirectory()
    )
      throw new Error("Invalid temporary directory");
    if (!fs.existsSync(this.tempPath)) {
      if (this.configService.get("NODE_ENV") === "production")
        throw new Error(
          "Upload workspace unavailable: provision legacy .tmp before startup",
        );
      fs.mkdirSync(this.tempPath, { recursive: true });
    }
  }

  placementForPath(absolutePath: string) {
    this.registry.assertLegacyAccess(true);
    return this.registry.placementForPath(absolutePath);
  }

  resolveFilePath(file: FilePlacement, allowMissing = false): string {
    return this.registry.resolve(file, allowMissing);
  }

  /**
   * Return a read-only FD opened below a pinned and verified storage root.
   * No pathname-based fallback: native openat2 is mandatory on Linux.
   * The caller owns the returned FD and must close it.
   */
  openReadOnlyFileSecure(absolutePath: string): number {
    const boundary = this.secureReadBoundary;
    if (!boundary) {
      throw new Error("Secure storage reads require Linux");
    }

    return openPinnedStorageFile(
      this.registry, boundary, absolutePath,
    );
  }

  /**
   * No storage I/O and no new enrollment.
   * The original root and marker anchors must outlive the receiving worker.
   */
  getPreviewIoAuthority(): PreviewIoAuthority {
    if (!this.secureReadBoundary || !this.secureReadIdentity) {
      throw new Error("Secure preview requires Linux");
    }

    return {
      root: this.storagePath,
      production: this.configService.get("NODE_ENV") === "production",
      fingerprint: this.registry.mounts.pinnedFingerprint(LEGACY_STORAGE_ID),
      descriptor: this.secureReadBoundary.pinnedDescriptor(),
      identity: { ...this.secureReadIdentity },
    };
  }

  /**
   * Preview filesystem operations run in bounded worker lanes.
   * Never retry through a synchronous storage fallback.
   */
  async readPreviewSnapshot(
    file: PreviewIoFile,
    mode: PreviewIoInput["mode"],
    signal?: AbortSignal,
  ): Promise<PreviewIoSnapshot> {
    this.assertPreviewIoAvailable(signal);
    this.previewIo ??= this.createPreviewIoLane();

    const result = await this.previewIo.run(
      previewIoInput(file, mode),
      signal,
    );

    return previewIoSnapshot(result);
  }

  async probeViewerOriginal(
    file: FilePlacement & { contentGeneration: string | null },
    signal?: AbortSignal,
  ): Promise<ViewerProbe> {
    this.assertPreviewIoAvailable(signal);
    this.viewerIo ??= this.createPreviewIoLane();
    const result = await this.viewerIo.run({
      mode: "viewer",
      placement: {
        storageLocationId: file.storageLocationId,
        relativeObjectKey: file.relativeObjectKey,
        storagePath: file.storagePath,
      },
      generation: file.contentGeneration,
    }, signal);

    if (result.ok) return result;
    if (result.status === 413) throw new PayloadTooLargeException("Viewer content exceeds limits");
    if (result.status === 415) throw new UnsupportedMediaTypeException("Viewer format unavailable");
    if (result.status === 404) throw new NotFoundException("Viewer content unavailable");
    throw new ServiceUnavailableException("Preview unavailable");
  }

  private assertPreviewIoAvailable(signal?: AbortSignal) {
    if (this.storageClosing || signal?.aborted) {
      throw new ServiceUnavailableException("Preview unavailable");
    }
  }

  private createPreviewIoLane<I, O>(): PreviewIoLane<I, O> {
    try {
      return new PreviewIoLane(new Worker(
        path.join(__dirname, "../previews/preview-io-worker.js"),
        {
          workerData: this.getPreviewIoAuthority(),
          execArgv: [],
          trackUnmanagedFds: true,
        },
      ));
    } catch {
      throw new ServiceUnavailableException("Preview unavailable");
    }
  }

  /** Prepare the configured local SSD identity once at startup, even before
   * the first upload. Never enroll from a diagnostics request or probe writes.
   * Missing/disabled/foreign mounts do not prevent HDD service startup. */
  private pinConfiguredSsdAtStartup(): void {
    const binding = this.ssdBinding;
    const enabled = this.configService.get("UPLOAD_SSD_ENABLED");
    if (!binding || (enabled !== "true" && enabled !== true) ||
        process.platform !== "linux" || process.getuid?.() === 0 || process.geteuid?.() === 0)
      return;
    try {
      // Inspect the exact, operator-approved ext4/xfs namespace mapping before
      // any filesystem call on the optional SSD. Foreign/nested mounts fail closed.
      if (!linuxMountIdentity(binding.root, fs.readFileSync("/proc/self/mountinfo", "utf8"), binding.expectedMount))
        return;
      const hdd = JSON.parse(this.registry.mounts.pinnedFingerprint(LEGACY_STORAGE_ID));
      const root = fs.lstatSync(binding.root);
      if (!root.isDirectory() || root.isSymbolicLink() || root.dev === hdd[0])
        return;
      this.registry.mounts.inspect(binding.id, false);
    } catch {
      // Optional unavailable SSD must not block permanent storage. The existing
      // upload admission independently validates the exact mount and marker.
    }
  }

  /** Diagnostics inherit existing authority only; never enroll or probe here. */
  diagnosticsAuthority() {
    const capture = (id: string) => {
      try { return { binding: this.registry.mounts.approved(id), fingerprint: this.registry.mounts.pinnedFingerprint(id) }; }
      catch { return null; }
    };
    const flag = this.configService.get("UPLOAD_SSD_ENABLED");
    const hdd = capture(LEGACY_STORAGE_ID);
    let ssd = capture(SSD_UPLOAD_WORKSPACE.id);
    // The SSD pin can exist even if getPreparedSsdRoot subsequently rejected
    // two mounts on one device. Never represent that as separate capacity.
    if (ssd) {
      try { if (!hdd || JSON.parse(hdd.fingerprint)[0] === JSON.parse(ssd.fingerprint)[0]) ssd = null; }
      catch { ssd = null; }
    }
    return { hdd, ssd, ssdConfigured: this.ssdBinding !== undefined,
      ssdEnabled: flag === "true" || flag === true };
  }

  getStoragePath(): string {
    this.registry.assertLegacyAccess();
    return this.storagePath;
  }

  getTempPath(): string {
    this.registry.assertTemporaryPath(this.tempPath);
    return this.tempPath;
  }

  /** Stage 1 preparation only. Never used for File placement or normal upload admission. */
  getPreparedSsdRoot(): string {
    if (!this.ssdBinding) throw new Error("Temporary SSD is not configured");
    this.registry.mounts.assertAccess(SSD_UPLOAD_WORKSPACE.id, true);
    // A second directory/bind of the permanent filesystem is not a second volume.
    if (
      fs.lstatSync(this.ssdBinding.root).dev ===
      fs.lstatSync(this.storagePath).dev
    )
      throw new Error("Temporary SSD must use a separate filesystem");
    return this.ssdBinding.root;
  }

  assertPreparedSsdPath(absolute: string): string {
    const root = this.getPreparedSsdRoot();
    if (
      typeof absolute !== "string" ||
      absolute !== path.resolve(absolute) ||
      absolute.includes("\\") ||
      absolute.includes("\0") ||
      !(absolute === root || absolute.startsWith(root + path.sep))
    )
      throw new Error("Unsafe temporary SSD path");
    const rootStat = fs.lstatSync(root);
    const realRoot = fs.realpathSync(root);
    let current = root;
    for (const component of path
      .relative(root, absolute)
      .split(path.sep)
      .filter(Boolean)) {
      current = path.join(current, component);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(current);
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") return absolute;
        throw error;
      }
      if (
        stat.isSymbolicLink() ||
        stat.dev !== rootStat.dev ||
        fs.realpathSync(current) !==
          path.join(realRoot, path.relative(root, current)) ||
        (stat.isDirectory() &&
          ((stat.mode & 0o022) !== 0 || stat.uid !== process.getuid?.()))
      )
        throw new Error("Unsafe temporary SSD object");
    }
    return absolute;
  }

  preparedSsdDiagnostic() {
    return this.ssdBinding
      ? this.registry.mounts.inspect(SSD_UPLOAD_WORKSPACE.id)
      : undefined;
  }

  generateSafeFilename(originalName: string): string {
    const ext = path.extname(originalName);
    const baseName = path.basename(originalName, ext);
    const safeBase = baseName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const unique = crypto.randomBytes(8).toString("hex");
    return `${safeBase}_${unique}${ext.toLowerCase()}`;
  }

  generatePath(userId: number, filename: string): string {
    this.registry.assertLegacyAccess(true);
    const userDir = path.join(this.storagePath, String(userId));
    this.registry.keyFromAbsolute(path.join(userDir, "probe"), true);
    if (!fs.existsSync(userDir)) {
      fs.mkdirSync(userDir, { recursive: true });
    }
    const fullPath = path.join(userDir, filename);
    return this.ensureWithinStorageRoot(fullPath);
  }

  /**
   * Generate a deterministic final path keyed by uploadId.
   * Retries of the same completeUpload reuse this path instead of
   * creating duplicate files (O-09).
   */
  generateFinalPath(
    userId: number,
    uploadId: string,
    filename: string,
  ): string {
    this.registry.assertLegacyAccess(true);
    const userDir = path.join(this.storagePath, String(userId));
    this.registry.keyFromAbsolute(path.join(userDir, "probe"), true);
    if (!fs.existsSync(userDir)) {
      fs.mkdirSync(userDir, { recursive: true });
    }
    const ext = path.extname(filename);
    const baseName = path.basename(filename, ext);
    const safeBase = baseName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const diskName = `${safeBase}_${uploadId}${ext.toLowerCase()}`;
    // Logical names live in metadata. A valid 255-character user name can
    // exceed the filesystem's 255-byte component limit after adding the UUID
    // or encoding a Unicode extension. Preserve ordinary paths unchanged.
    const boundedDiskName =
      Buffer.byteLength(diskName, "utf8") > 255
        ? `${uploadId}.upload`
        : diskName;
    const fullPath = path.join(userDir, boundedDiskName);
    return this.ensureWithinStorageRoot(fullPath);
  }

  ensureWithinStorageRoot(targetPath: string): string {
    const resolved = path.resolve(targetPath);
    const root = path.resolve(this.storagePath);
    if (!resolved.startsWith(root + path.sep) && resolved !== root) {
      throw new Error("Path traversal detected");
    }
    if (resolved !== targetPath || resolved === root)
      throw new Error("Path traversal detected");
    this.registry.keyFromAbsolute(resolved, true);
    return resolved;
  }

  async writeFile(filePath: string, data: Buffer | Readable): Promise<void> {
    this.assertTrustedPath(filePath);
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    if (Buffer.isBuffer(data)) {
      fs.writeFileSync(filePath, data);
    } else {
      return new Promise((resolve, reject) => {
        const stream = fs.createWriteStream(filePath);
        data.pipe(stream);
        stream.on("finish", () => resolve());
        stream.on("error", (err) => reject(err));
      });
    }
  }

  async readFile(filePath: string): Promise<Readable> {
    this.assertTrustedPath(filePath, false);
    this.registry.keyFromAbsolute(filePath);
    return fs.createReadStream(filePath);
  }

  /**
   * Copy from an already authorized, secure source FD.
   * The caller retains ownership of sourceFd and of the returned destination
   * lease. Keep the destination lease open until metadata commit is resolved:
   * cleanup() removes only the inode created by this operation.
   */
  /**
   * For a copy attempt that has fully stopped without returning a lease.
   * Never call while an I/O worker may still be writing the destination.
   * Does not unlink any inode.
   */

  /**
   * Exclusive filesystem fence for offline recovery.
   * External host fencing is still mandatory: unrelated writers
   * and processes bypassing this flock remain out of scope.
   */
  async withCopyRecoveryRootLock<T>(operation: () => Promise<T>): Promise<T> {
    const boundary = this.secureReadBoundary;

    if (!boundary || typeof operation !== "function") {
      throw new ServiceUnavailableException(
        "Secure copy recovery root lock unavailable",
      );
    }

    this.registry.mounts.assertAccess(LEGACY_STORAGE_ID, true);

    const fd = boundary.directory(this.storagePath);

    try {
      // Native LOCK_EX | LOCK_NB on the pinned root inode.
      // The independent FD stays open throughout the transaction.
      boundary.lock(fd);
      this.registry.mounts.assertAccess(LEGACY_STORAGE_ID, true);
      return await operation();
    } finally {
      fs.closeSync(fd);
    }
  }

  confirmCopyDestinationAbsent(destinationPath: string): void {
    const boundary = this.secureReadBoundary;
    if (!boundary) {
      throw new ServiceUnavailableException(
        "Secure copy absence proof requires Linux",
      );
    }

    this.registry.mounts.assertAccess(LEGACY_STORAGE_ID, true);
    const destination = this.ensureWithinStorageRoot(destinationPath);
    const parentFd = boundary.directory(path.dirname(destination));

    try {
      let destinationFd: number | undefined;

      try {
        destinationFd = boundary.open(destination, "r");
      } catch (error) {
        if ((error as { code?: string }).code !== "ENOENT") {
          throw error;
        }
      }

      if (destinationFd !== undefined) {
        fs.closeSync(destinationFd);
        throw new ServiceUnavailableException(
          "Copy destination exists; recovery required",
        );
      }

      // Confirm the absent directory entry on the approved filesystem.
      fs.fsyncSync(parentFd);
      this.registry.mounts.assertAccess(LEGACY_STORAGE_ID, true);
    } finally {
      fs.closeSync(parentFd);
    }
  }

  async copyOpenedFileSecure(
    sourceFd: number,
    expectedSize: number,
    destinationPath: string,
    signal?: AbortSignal,
  ): Promise<{ cleanup(): void; release(): void }> {
    if (
      !Number.isSafeInteger(sourceFd) ||
      sourceFd < 0 ||
      !Number.isSafeInteger(expectedSize) ||
      expectedSize < 0
    ) {
      throw new Error("Invalid secure copy parameters");
    }

    const boundary = this.secureReadBoundary;
    if (!boundary) throw new Error("Secure copy requires Linux");

    if (signal?.aborted) {
      throw new ServiceUnavailableException("Secure copy cancelled");
    }
    if (this.activeSecureCopies >= 4) {
      throw new ServiceUnavailableException(
        "Secure copy concurrency limit exceeded",
      );
    }

    this.activeSecureCopies += 1;
    try {
      this.registry.mounts.assertAccess(LEGACY_STORAGE_ID, true);
      const destination = this.ensureWithinStorageRoot(destinationPath);

      const before = fs.fstatSync(sourceFd);
      if (
        !before.isFile() ||
        before.nlink !== 1 ||
        before.uid !== process.geteuid?.() ||
        before.size !== expectedSize
      ) {
        throw new Error("Unsafe or changed copy source");
      }

      // Native openat2 O_EXCL/O_NOFOLLOW with immutable root FD.
      const destinationFd = boundary.open(destination, "wx");
      let complete = false;

      try {
        let lastProgress = performance.now();

        const assertCopyActive = () => {
          if (signal?.aborted) {
            throw new ServiceUnavailableException("Secure copy cancelled");
          }
          if (performance.now() - lastProgress > 60_000) {
            throw new ServiceUnavailableException("Secure copy idle timeout");
          }
        };

        assertCopyActive();
        const buffer = Buffer.allocUnsafe(256 * 1024);
        let position = 0;

        while (position < expectedSize) {
          assertCopyActive();
          const length = Math.min(buffer.length, expectedSize - position);

          const read = await new Promise<number>((resolve, reject) => {
            fs.read(
              sourceFd,
              buffer,
              0,
              length,
              position,
              (error, bytesRead) => {
                if (error) reject(error);
                else resolve(bytesRead);
              },
            );
          });

          assertCopyActive();
          if (read <= 0) throw new Error("Copy source changed during reading");

          let written = 0;
          while (written < read) {
            const count = await new Promise<number>((resolve, reject) => {
              fs.write(
                destinationFd,
                buffer,
                written,
                read - written,
                position + written,
                (error, bytesWritten) => {
                  if (error) reject(error);
                  else resolve(bytesWritten);
                },
              );
            });

            assertCopyActive();
            if (count <= 0) throw new Error("Copy destination write stalled");
            written += count;
            lastProgress = performance.now();
          }

          position += read;
        }

        assertCopyActive();
        const after = fs.fstatSync(sourceFd);
        const result = fs.fstatSync(destinationFd);

        if (
          before.dev !== after.dev ||
          before.ino !== after.ino ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          before.ctimeMs !== after.ctimeMs ||
          !result.isFile() ||
          result.nlink !== 1 ||
          result.size !== expectedSize
        ) {
          throw new Error("Copy source or destination changed");
        }

        await new Promise<void>((resolve, reject) => {
          fs.fsync(destinationFd, (error) => {
            if (error) reject(error);
            else resolve();
          });
        });

        assertCopyActive();
        this.registry.mounts.assertAccess(LEGACY_STORAGE_ID, true);

        const parentFd = boundary.directory(path.dirname(destination));
        try {
          fs.fsyncSync(parentFd);
        } finally {
          fs.closeSync(parentFd);
        }

        assertCopyActive();
        complete = true;
        let released = false;
        let unlinked = false;
        let removed = false;

        return {
          cleanup() {
            if (released) throw new Error("Secure copy lease already released");
            if (removed) return;

            // Verify the exact owned inode before unlinking.
            if (!unlinked) {
              boundary.removeOwned(destination, destinationFd);
              unlinked = true;
            }

            // An unlink is not durably confirmed until its parent
            // directory is synced. Retry only this step if fsync fails.
            const parentFd = boundary.directory(path.dirname(destination));
            try {
              fs.fsyncSync(parentFd);
              removed = true;
            } finally {
              fs.closeSync(parentFd);
            }
          },
          release() {
            if (released) return;
            released = true;
            fs.closeSync(destinationFd);
          },
        };
      } finally {
        if (!complete) {
          try {
            // Unlink only the inode owned by this open descriptor.
            boundary.removeOwned(destination, destinationFd);

            // A successful unlink must also be durable.
            const parentFd = boundary.directory(path.dirname(destination));
            try {
              fs.fsyncSync(parentFd);
            } finally {
              fs.closeSync(parentFd);
            }
          } catch {
            // The caller must independently prove absence before
            // releasing the durable copy reservation.
            this.logger.error("Failed to clean incomplete secure copy");
          } finally {
            fs.closeSync(destinationFd);
          }
        }
      }
    } finally {
      this.activeSecureCopies -= 1;
    }
  }

  async copyFile(sourcePath: string, destinationPath: string): Promise<void> {
    this.registry.assertLegacyAccess(true);
    const safeSourcePath = this.ensureWithinStorageRoot(sourcePath);
    const safeDestinationPath = this.ensureWithinStorageRoot(destinationPath);
    await fs.promises.copyFile(
      safeSourcePath,
      safeDestinationPath,
      fs.constants.COPYFILE_EXCL,
    );
  }

  /** Only version cleanup calls this with its verified, journaled descriptor.
   * Native removal compares its inode atomically against the confined name. */
  async removeVersionOwned(placement: FilePlacement, fd:number): Promise<void> {
    const boundary=this.secureReadBoundary;
    if(!boundary) throw new ServiceUnavailableException("Secure version cleanup requires Linux");
    this.registry.mounts.assertAccess(LEGACY_STORAGE_ID,true);
    const target=this.resolveFilePath(placement);
    boundary.removeVersionOwned(target,fd);
    await boundary.syncDirectory(path.dirname(target));
    this.registry.mounts.assertAccess(LEGACY_STORAGE_ID,true);
  }

  async deleteFile(filePath: string): Promise<void> {
    this.registry.assertLegacyAccess(true);
    const safePath = this.ensureWithinStorageRoot(filePath);
    try {
      await fs.promises.unlink(safePath);
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") {
        throw error;
      }
    }
  }

  fileExists(filePath: string): boolean {
    const safePath = this.ensureWithinStorageRoot(filePath);
    return fs.existsSync(safePath);
  }

  getFileSize(filePath: string): number {
    this.assertTrustedPath(filePath, false);
    try {
      return fs.statSync(filePath).size;
    } catch {
      return 0;
    }
  }

  getStorageUsage(userId: number): number {
    this.registry.assertLegacyAccess();
    const userDir = path.join(this.storagePath, String(userId));
    if (!fs.existsSync(userDir)) return 0;
    this.registry.assertDirectoryPath(userDir);
    return this.calculateDirSize(userDir);
  }

  /** Revalidate legacy admission before existing direct FS operations. Not openat2. */
  assertTrustedPath(absolute: string, write = true, directory = false): string {
    this.registry.assertLegacyAccess(write);
    if (
      absolute === this.tempPath ||
      absolute.startsWith(this.tempPath + path.sep)
    )
      return this.registry.assertTemporaryPath(absolute, write);
    if (directory) return this.registry.assertDirectoryPath(absolute, write);
    return this.ensureWithinStorageRoot(absolute);
  }

  assertTemporaryPath(absolute: string): string {
    return this.registry.assertTemporaryPath(absolute);
  }

  storageDiagnostic(writeProbe = false) {
    return this.registry.mounts.inspect(LEGACY_STORAGE_ID, writeProbe);
  }

  private calculateDirSize(dirPath: string): number {
    let size = 0;
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Unsafe storage object");
      if (entry.isDirectory()) {
        this.registry.assertDirectoryPath(fullPath);
        size += this.calculateDirSize(fullPath);
      } else {
        this.registry.keyFromAbsolute(fullPath);
        size += fs.lstatSync(fullPath).size;
      }
    }
    return size;
  }
}
