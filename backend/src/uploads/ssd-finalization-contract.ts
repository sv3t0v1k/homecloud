import { FileEntity } from "../entities/file.entity";

export interface FinalizationBinding {
  sourceWorkspaceId: string;
  sourceRoot: string;
  sourcePath: string;
  sourceDevice: string;
  sourceInode: string;
  sourceDirectoryDevice: string;
  sourceDirectoryInode: string;
  targetStorageId: string;
  targetRoot: string;
  targetDevice: string;
  targetInode: string;
  targetDirectoryDevice: string;
  targetDirectoryInode: string;
  /** Private capability stored only in the immutable operation binding. */
  temporaryOwnershipKey?: string;
  temporaryPath: string;
  storagePath: string;
  relativeObjectKey: string;
}
export interface FinalizationOperation {
  id: string;
  sessionId: number;
  userId: number;
  uploadId: string;
  filename: string;
  parentId: number | null;
  totalSize: number;
  chunkSize: number;
  totalChunks: number;
  expectedSha256: string;
  mimeType?: string;
  mimeTypeCheckpointed?: boolean;
  binding: FinalizationBinding;
}
export interface FinalizationChunk {
  chunkIndex: number;
  byteSize: number;
  sha256: string;
}
export interface FinalizationStore {
  begin(input: {
    id: string;
    userId: number;
    uploadId: string;
    expectedSha256: string;
    binding: FinalizationBinding;
  }): Promise<FinalizationOperation>;
  recordTarget(
    operationId: string,
    identity: { device: string; inode: string },
  ): Promise<void>;
  recordMimeType?(operationId: string, mimeType: string): Promise<void>;
  chunks(operationId: string): AsyncIterable<FinalizationChunk>;
  transition(
    operationId: string,
    from: "assembling" | "verified" | "publishing",
    to: "verified" | "publishing" | "published",
  ): Promise<void>;
  commit(operationId: string, startedAt?:number): Promise<FileEntity>;
}
export interface FinalizationFilesystem {
  prepare(
    userId: number,
    uploadId: string,
    operationId: string,
  ): FinalizationBinding;
  assertBinding(binding: FinalizationBinding): void;
  openChunk(binding: FinalizationBinding, index: number): number;
  /** Prepare only an anonymous inode; never create a name before reservation. */
  prepareTemporary?(binding: FinalizationBinding): void;
  createTemporary(binding: FinalizationBinding): number;
  /** Optional, non-durable writeback hint for one completed 8MiB range. */
  hintWriteback?(binding: FinalizationBinding, fd: number, offset: number): Promise<boolean>;
  openMetadata?(binding: FinalizationBinding): number;
  publish(binding: FinalizationBinding): void;
  close(): void;
}
