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
} from "typeorm";
import { UserEntity } from "./user.entity";
import { FileEntity } from "./file.entity";

@Entity("folders")
@Index(["parentId"])
@Index(["userId"])
export class FolderEntity {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ length: 255 })
  name!: string;

  @Column({ default: false, name: "isDeleted" })
  isDeleted!: boolean;

  @Column({ type: "timestamp", nullable: true, name: "deletedAt" })
  deletedAt!: Date | null;

  @Column({ type: "uuid", nullable: true })
  trashGeneration!: string | null;

  @Column({ type: "jsonb", nullable: true })
  originalParentPath!: string[] | null;

  @Column({ nullable: true, name: "parentId" })
  parentId!: number | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;

  @ManyToOne(() => UserEntity, (user) => user.files, { onDelete: "CASCADE" })
  @JoinColumn({ name: "userId" })
  user!: UserEntity;

  @Column({ name: "userId" })
  userId!: number;

  @ManyToOne(() => FolderEntity, (folder) => folder.children, {
    nullable: true,
    onDelete: "SET NULL",
  })
  @JoinColumn({ name: "parentId" })
  parent!: FolderEntity;

  @OneToMany(() => FolderEntity, (folder) => folder.children)
  children!: FolderEntity[];

  @OneToMany(() => FileEntity, (file) => file.parent)
  files!: FileEntity[];

  @OneToMany(() => FileEntity, (file) => file.folder)
  mirrorFiles!: FileEntity[];
}
