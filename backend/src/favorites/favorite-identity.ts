import { createHash } from "node:crypto";

/** Один формат для записи закладки и проверки в транзакции выдачи файла. */
export function externalFavoriteIdentity(
  source: string,
  entry: string,
): string {
  return JSON.stringify([source, entry]);
}

/** Непрозрачная версия метки, не путь, не разрешение и не секрет выдачи. */
export function externalFavoriteVersion(identity: string): string {
  return createHash("sha256").update(identity).digest("hex");
}
