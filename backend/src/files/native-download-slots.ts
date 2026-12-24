import { HttpException, HttpStatus } from "@nestjs/common";

/** Локальный предел на дополнительные потоки. Единственный исходный поток не ждёт в очереди. */
export class NativeDownloadSlots {
  private total = 0;
  private byUser = new Map<number, number>();
  private byFile = new Map<string, number>();

  acquire(userId: number, fileId: number): () => void {
    const key = `${userId}:${fileId}`;
    const user = this.byUser.get(userId) ?? 0,
      file = this.byFile.get(key) ?? 0;
    if (this.total >= 16 || user >= 4 || file >= 2)
      throw new HttpException(
        "Too many active download ranges",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    this.total++;
    this.byUser.set(userId, user + 1);
    this.byFile.set(key, file + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.total--;
      this.drop(this.byUser, userId);
      this.drop(this.byFile, key);
    };
  }
  private drop<K>(map: Map<K, number>, key: K): void {
    const count = (map.get(key) ?? 1) - 1;
    if (count) map.set(key, count);
    else map.delete(key);
  }
}
