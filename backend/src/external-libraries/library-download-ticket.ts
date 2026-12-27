import { Injectable, HttpException, HttpStatus } from "@nestjs/common";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { UserInfo } from "../auth/jwt.strategy";

export const libraryDownloadTtlMs = 60_000;
type TicketTarget = {
  actor: UserInfo;
  library: string;
  file: string;
  favoriteVersion?: string;
  nfsVersion?: string;
  localIdentity?: string;
};
type Ticket = TicketTarget & { expiresAt: number; digest: Buffer };

function ticketDigest(secret: string) {
  return createHash("sha256").update(secret).digest();
}

@Injectable()
export class LibraryDownloadTickets {
  private readonly tickets = new Map<string, Ticket>();

  issue(
    actor: UserInfo,
    library: string,
    file: string,
    now = Date.now(),
    favoriteVersion?: string,
    nfsVersion?: string,
    localIdentity?: string,
  ) {
    let count = 0;
    for (const [id, ticket] of this.tickets) {
      if (ticket.expiresAt <= now) this.tickets.delete(id);
      else if (ticket.actor.userId === actor.userId) count++;
    }
    if (count >= 8 || this.tickets.size >= 1024)
      throw new HttpException(
        "Too many pending downloads",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    const id = randomBytes(16).toString("hex");
    const secret = randomBytes(32).toString("hex");
    this.tickets.set(id, {
      actor: { ...actor },
      library,
      file,
      ...(favoriteVersion !== undefined ? { favoriteVersion } : {}),
      ...(nfsVersion !== undefined ? { nfsVersion } : {}),
      ...(localIdentity !== undefined ? { localIdentity } : {}),
      expiresAt: now + libraryDownloadTtlMs,
      digest: ticketDigest(secret),
    });
    return { id, secret };
  }

  take(
    id: string,
    secret: string | undefined,
    consume: boolean,
    now = Date.now(),
  ): TicketTarget | undefined {
    if (!/^[a-f0-9]{32}$/.test(id) || !secret || !/^[a-f0-9]{64}$/.test(secret))
      return undefined;
    const ticket = this.tickets.get(id);
    if (!ticket) return undefined;
    if (ticket.expiresAt <= now) {
      this.tickets.delete(id);
      return undefined;
    }
    if (!timingSafeEqual(ticket.digest, ticketDigest(secret))) return undefined;
    if (consume) this.tickets.delete(id);
    return {
      actor: { ...ticket.actor },
      library: ticket.library,
      file: ticket.file,
      ...(ticket.nfsVersion !== undefined
        ? { nfsVersion: ticket.nfsVersion }
        : {}),
      ...(ticket.localIdentity !== undefined
        ? { localIdentity: ticket.localIdentity }
        : {}),
      ...(ticket.favoriteVersion !== undefined
        ? { favoriteVersion: ticket.favoriteVersion }
        : {}),
    };
  }
}
