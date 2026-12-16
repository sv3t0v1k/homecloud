export interface GuestLibraryLink {
  readonly sourceIdentity: string;
  readonly rootFolderId: string;
  readonly folderIdentity: string;
  readonly creatorId: string;
  readonly read: boolean;
  readonly deposit: boolean;
  readonly active: boolean;
  readonly validUntilMs: number;
}

export interface GuestLibraryState {
  readonly sourceIdentity: string;
  readonly folderIdentity: string;
  /** Current permission for this link's creator and exact folder. */
  readonly creatorMayPublish: boolean;
  /** Trusted server result: current source, exact folder and link credentials were verified. */
  readonly verified: boolean;
  readonly publisherReady: boolean;
}

interface GuestLibraryRequest {
  readonly action: "read" | "deposit";
  readonly folderId: string;
  readonly nowMs: number;
  /** Server-side scope and guest-visibility check, never taken from HTTP input. */
  readonly readInScope: boolean;
}

export function decideGuestLibraryAccess(
  link: GuestLibraryLink,
  state: GuestLibraryState,
  request: GuestLibraryRequest,
): boolean {
  if (
    !link.active ||
    !state.verified ||
    !state.creatorMayPublish ||
    !link.creatorId ||
    !link.sourceIdentity ||
    !link.folderIdentity ||
    !link.rootFolderId ||
    !Number.isSafeInteger(request.nowMs) ||
    !Number.isSafeInteger(link.validUntilMs) ||
    request.nowMs >= link.validUntilMs ||
    link.sourceIdentity !== state.sourceIdentity ||
    link.folderIdentity !== state.folderIdentity
  )
    return false;

  if (request.action === "read") return link.read && request.readInScope;
  if (request.action === "deposit") {
    return (
      link.deposit &&
      state.publisherReady &&
      request.folderId === link.rootFolderId
    );
  }
  return false;
}
