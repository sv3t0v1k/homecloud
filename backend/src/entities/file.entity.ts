import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  OneToMany,
  JoinColumn,
  Index,
  Check,
} from "typeorm";
import { UserEntity } from "./user.entity";
import { FolderEntity } from "./folder.entity";
import { ShareLinkEntity } from "./share-link.entity";

import { StorageLocationEntity } from "./storage-location.entity";

@Entity("files")
@Index("UQ_files_placement", ["storageLocationId", "relativeObjectKey"], { unique: true })
@Check("CHK_files_placement", `("isFolder" AND "storageLocationId" IS NULL AND "relativeObjectKey" IS NULL AND "storagePath" IS NULL) OR (NOT "isFolder" AND "storageLocationId" IS NOT NULL AND "relativeObjectKey" IS NOT NULL AND "storagePath" IS NOT NULL)`)
@Index(["parentId"])
@Index(["isDeleted"])
@Index(["mimeType"])
@Index(["userId"])
export class FileEntity {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ length: 255 })
  name!: string;

  @Column({ length: 500, nullable: true, name: "storagePath" })
  storagePath!: string;

  @Column({ type: "uuid", nullable: true })
  storageLocationId!: string | null;

  @Column({ type: "text", nullable: true })
  relativeObjectKey!: string | null;

  @ManyToOne(() => StorageLocationEntity, { nullable: true, onDelete: "RESTRICT" })
  @JoinColumn({ name: "storageLocationId", foreignKeyConstraintName: "FK_files_storage_location" })
  storageLocation!: StorageLocationEntity | null;

  @Column({ type: "bigint", default: 0, name: "size" })
  size!: number;

  @Column({ length: 100, nullable: true, name: "mimeType" })
  mimeType!: string;

  @Column({ type: "text", nullable: true, name: "checksum" })
  checksum!: string;

  @Column({ type: "uuid", nullable: true })
  contentGeneration!: string | null;

  @Column({ type: "varchar", length: 64, nullable: true })
  contentSha256!: string | null;

  @Column({ type: "bigint", nullable: true })
  contentSize!: string | null;

  @Column({ type: "text", nullable: true })
  previewBinding!: string | null;

  @Column({ default: false, name: "isFolder" })
  isFolder!: boolean;

  @Column({ default: false, name: "isDeleted" })
  isDeleted!: boolean;

  @Column({ default: false, name: "isStarred" })
  isStarred!: boolean;

  @Column({ type: "timestamp", nullable: true, name: "deletedAt" })
  deletedAt!: Date | null;

  @Column({ type: "uuid", nullable: true })
  trashGeneration!: string | null;

  @Column({ type: "jsonb", nullable: true })
  originalParentPath!: string[] | null;

  @Column({ nullable: true, name: "parentId" })
  parentId!: number | null;

  @Column({ nullable: true, name: "folderId" })
  folderId!: number | null;

  @Column({ default: 0, name: "version", type: "bigint" })
  version!: number;

  @Column({ type: "varchar", length: 255, nullable: true, name: "uploadId" })
  uploadId!: string | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;

  @ManyToOne(() => UserEntity, (user) => user.files, { onDelete: "CASCADE" })
  @JoinColumn({ name: "userId" })
  user!: UserEntity;

  @Column({ name: "userId" })
  userId!: number;

  @ManyToOne(() => FolderEntity, (folder) => folder.files, {
    nullable: true,
    onDelete: "SET NULL",
  })
  @JoinColumn({ name: "parentId" })
  parent!: FolderEntity;

  @ManyToOne(() => FolderEntity, (folder) => folder.mirrorFiles, {
    nullable: true,
    onDelete: "SET NULL",
  })
  @JoinColumn({ name: "folderId" })
  folder!: FolderEntity;

  @OneToMany(() => ShareLinkEntity, (share) => share.file)
  shares!: ShareLinkEntity[];
}
