import { INestApplication } from "@nestjs/common";
import helmet from "helmet";
import cors from "cors";
import rateLimit, { RateLimitExceededEventHandler } from "express-rate-limit";
import { ConfigService } from "@nestjs/config";
import { NextFunction, Request, Response } from "express";
import { clientIp } from "./trusted-proxy";
import { createViewerRequestBudget } from "./viewer-rate-limit";
import * as crypto from "crypto";
import { isIP } from "node:net";
import { JwtService } from "@nestjs/jwt";
import { JwtStrategy } from "../auth/jwt.strategy";
import { parseAccessSessionClaims } from "../auth/session-token";
import { bearerTokenFromHeader } from "../auth/guards/bearer-token";
import { browserDownloadErrorLocation } from "../sharing/browser-download-redirect";
import {
  UploadRateLimitService,
  UploadThrottleException,
  uploadRequestKind,
  markVerifiedTransfer,
  hasVerifiedTransfer,
  publicUploadRequestKind, markVerifiedPublicTransfer, hasVerifiedPublicTransfer,
} from "../uploads/upload-rate-limit";

export function buildCorsOptions(configService: ConfigService) {
  const frontendUrl = configService.get("FRONTEND_URL");
  const isProduction = configService.get("NODE_ENV") === "production";

  if (isProduction && !frontendUrl) {
    throw new Error(
      "FRONTEND_URL must be set in production for CORS configuration",
    );
  }

  const origin = isProduction
    ? frontendUrl
    : frontendUrl || ["http://localhost:5173", "http://127.0.0.1:5173"];

  return {
    origin,
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "X-Request-Id",
      "Authorization",
      "X-Requested-With",
      "X-Share-Password",
      "X-Share-Upload-Proof",
      "X-Replacement-Operation",
      "X-Replacement-Generation",
      "X-Replacement-Source",
      "X-Replacement-Sha256",
      "X-Replacement-Offset",
      "Idempotency-Key",
      "Range",
    ],
    exposedHeaders: [
      "Content-Disposition",
      "X-Request-Id",
      "Content-Length",
      "Content-Range",
      "Accept-Ranges",
      "Retry-After",
    ],
  };
}

const THUMBNAIL_PATH =
  /^\/api\/v1\/previews\/[1-9][0-9]*\/thumbnail\/?$/i;

function isThumbnailRequest(req: Request): boolean {
  return (
    (req.method === "GET" || req.method === "HEAD") &&
    THUMBNAIL_PATH.test(req.originalUrl.split("?")[0])
  );
}

// The rate-limit package is on v7: IPv6 subnet masking must be explicit.
// Only the configured trusted proxy can supply the client IP in production.
export function thumbnailClientKey(req: Request): string {
  const address = clientIp(req);
  const raw = address.split("%", 1)[0];

  if (isIP(raw) === 4) return `ip4:${raw}`;
  if (isIP(raw) !== 6) return "ip:unknown";

  // WHATWG URL canonicalizes IPv6 and expands IPv4-embedded tails to hex.
  const canonical = new URL(`http://[${raw}]/`).hostname.slice(1, -1);
  const [left, right] = canonical.split("::");
  const before = left ? left.split(":") : [];
  const after = right ? right.split(":") : [];

  const groups = canonical.includes("::")
    ? [
        ...before,
        ...Array(8 - before.length - after.length).fill("0"),
        ...after,
      ]
    : canonical.split(":");

  if (groups.length !== 8) return "ip:unknown";

  const prefix = groups.slice(0, 4)
    .map((group) => group.padStart(4, "0"))
    .join(":");

  return `ip6:${prefix}/64`;
}

export function getThumbnailRateLimitOptions() {
  return {
    keyGenerator: thumbnailClientKey,
    windowMs: 60 * 1000,
    max: 240,
    message: {
      statusCode: 429,
      message: "Too many thumbnail requests",
    },
  };
}

// Independent per-user limiter. Invalid, absent or malformed JWTs fall back
// to the same IP/subnet grouping; the IP limiter always runs first.
export function getThumbnailUserRateLimitOptions(jwtService?: JwtService) {
  return {
    windowMs: 60 * 1000,
    max: 240,
    message: {
      statusCode: 429,
      message: "Too many thumbnail requests",
    },
    keyGenerator: (req: Request): string => {
      const token = bearerTokenFromHeader(req.headers.authorization);

      if (jwtService && token) {
        try {
          const payload = jwtService.verify(token);
          if (
            Number.isSafeInteger(payload?.sub) &&
            payload.sub > 0
          ) {
            return `user:${payload.sub}`;
          }
        } catch {
          // Untrusted JWT never creates an attacker-selected user bucket.
        }
      }

      return thumbnailClientKey(req);
    },
  };
}

export function getGlobalRateLimitOptions() {
  return {
    keyGenerator: clientIp,
    windowMs: 60 * 1000,
    max: 100,
    message: { statusCode: 429, message: "Too many requests" },
    handler: publicDownloadRateLimitHandler,
  };
}


export function getSearchRateLimitOptions(jwtService?: JwtService) {
  return {
    windowMs: 60 * 1000,
    max: 12,
    message: { statusCode: 429, message: "Too many search requests" },
    keyGenerator: (req: Request): string => {
      const token = bearerTokenFromHeader(req.headers.authorization);
      if (jwtService && token) {
        try {
          const payload = jwtService.verify(token);
          if (Number.isSafeInteger(payload?.sub) && payload.sub > 0) {
            return `user:${payload.sub}`;
          }
        } catch {
          // Недействительные JWT учитываются по IP; JwtGuard отклонит их.
        }
      }
      return `ip:${clientIp(req)}`;
    },
  };
}

export function getAuthRateLimitOptions() {
  return {
    keyGenerator: clientIp,
    windowMs: 60 * 1000,
    max: 10,
    message: { statusCode: 429, message: "Too many auth requests" },
  };
}

export function getPublicSharingRateLimitOptions() {
  return {
    keyGenerator: clientIp,
    windowMs: 60 * 1000,
    max: 60,
    message: { statusCode: 429, message: "Too many public sharing requests" },
    handler: publicDownloadRateLimitHandler,
  };
}

export function getPublicSharingAttemptRateLimitOptions() {
  return {
    keyGenerator: clientIp,
    windowMs: 60 * 1000,
    max: 10,
    message: { statusCode: 429, message: "Too many share access attempts" },
    handler: publicDownloadRateLimitHandler,
  };
}

/**
 * Per-token attempt limiter (verify + download): 10/min per token, shared across
 * verify and download endpoints. Keyed by SHA-256 digest — raw token never used
 * as key, stored, or logged. Same query-string-safe extraction as the metadata
 * per-token limiter. Missing token → IP fallback (fail-safe).
 */
export function getPublicSharingAttemptTokenRateLimitOptions() {
  return {
    windowMs: 60 * 1000,
    max: 10,
    message: { statusCode: 429, message: "Too many requests for this share" },
    handler: publicDownloadRateLimitHandler,
    keyGenerator: (req: Request) => {
      const url = (req.originalUrl || req.url || "").split("?")[0];
      const match = /sharing\/public\/([^/]+)/.exec(url);
      if (match) {
        return `tok:${crypto.createHash("sha256").update(match[1]).digest("hex")}`;
      }
      return `ip:${clientIp(req)}`;
    },
  };
}

/**
 * Per-token limiter: defends a single share link from multi-IP abuse.
 * Keyed by SHA-256 digest of the token segment — raw token is never used as a
 * key, stored in the rate-limit store, or logged. Malformed/missing tokens
 * fall back to IP-based key so protection is never bypassed.
 */
export function getPublicSharingTokenRateLimitOptions() {
  return {
    windowMs: 60 * 1000,
    max: 30,
    message: { statusCode: 429, message: "Too many requests for this share" },
    handler: publicDownloadRateLimitHandler,
    keyGenerator: (req: Request) => {
      const url = (req.originalUrl || req.url || "").split("?")[0];
      const match = /sharing\/public\/([^/]+)/.exec(url);
      if (match) {
        return `tok:${crypto.createHash("sha256").update(match[1]).digest("hex")}`;
      }
      return `ip:${clientIp(req)}`;
    },
  };
}

const publicDownloadRateLimitHandler: RateLimitExceededEventHandler = (
  req,
  res,
  _next,
  options,
) => {
  // Body parsing follows the limiters, so the native form also marks its URL.
  // Never use a client-supplied redirect destination.
  const [pathname, query = ""] = req.originalUrl.split("?", 2);
  const match = /^\/api\/v1\/sharing\/public\/([A-Za-z0-9-]{1,128})\/download$/.exec(
    pathname,
  );
  const browserMarker = new URLSearchParams(query).getAll("browserDownload");
  if (
    req.method === "POST" &&
    match &&
    browserMarker.length === 1 &&
    browserMarker[0] === "1" &&
    req.is("application/x-www-form-urlencoded") ===
      "application/x-www-form-urlencoded" &&
    req.headers.accept?.includes("text/html") === true
  ) {
    res.set("Cache-Control", "no-store");
    res.redirect(303, browserDownloadErrorLocation(match[1], "busy"));
    return;
  }
  res.status(options.statusCode).send(options.message);
};

export function applySecurityMiddleware(
  app: INestApplication,
  configService: ConfigService,
  transfer?: { jwtService: JwtService; jwtStrategy?: Pick<JwtStrategy, "validate">; uploads: UploadRateLimitService; publicUploads?: { admit(token: string, proof: string | undefined, uploadId: string): Promise<{ userId: number }> } },
): void {
  app.use(
    helmet({
      contentSecurityPolicy: false,
      // TLS ingress owns HSTS; internal HTTP must never assert it.
      hsts: false,
    }),
  );

  // Set before CORS and every limiter so errors and preflight are also private.
  app.use(
    "/api/v1/sharing/public",
    (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader("Cache-Control", "no-store");
      next();
    },
  );

  app.use("/api/v1/private-shares", (_req:Request,res:Response,next:NextFunction)=>{
    res.setHeader("Cache-Control","private, no-store");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy","same-origin");
    next();
  });

  app.use(cors(buildCorsOptions(configService)));

  if (transfer) {
    app.use(async (req: Request, res: Response, next: NextFunction) => {
      const publicKind = publicUploadRequestKind(req);
      if (publicKind) {
        try {
          transfer.uploads.admitIp(clientIp(req), publicKind);
          const [, token, uploadId] = /^\/api\/v1\/sharing\/public\/([^/]+)\/uploads\/session\/([^/]+)/.exec(req.path)!;
          transfer.uploads.admitShare(crypto.createHash("sha256").update(token).digest("hex"), publicKind);
          if (req.secure && transfer.publicUploads) {
            const proof = req.headers["x-share-upload-proof"];
            const admitted = await transfer.publicUploads.admit(token, typeof proof === "string" ? proof : undefined, uploadId);
            markVerifiedPublicTransfer(req, admitted.userId);
          }
        } catch (error) {
          if (error instanceof UploadThrottleException) {
            res.setHeader("Retry-After", String(error.retryAfter));
            res.status(429).json({ statusCode: 429, message: "Upload busy; retry later" });
            return;
          }
          // Invalid capability retains ordinary public limits; the route guard refuses it.
        }
        return next();
      }
      const kind = uploadRequestKind(req);
      if (!kind) return next();
      // Cheap bounded admission precedes signature checks, and all payload parsing.
      try {
        transfer.uploads.admitIp(clientIp(req), kind);
      } catch (error) {
        if (!(error instanceof UploadThrottleException)) return next(error);
        res.setHeader("Retry-After", String(error.retryAfter));
        res.status(429).json({ statusCode: 429, message: error.message });
        return;
      }
      const token = bearerTokenFromHeader(req.headers.authorization);
      if (token) {
        try {
          const payload: unknown = transfer.jwtService.verify(token, {
            algorithms: ["HS256"],
          });

          const claims = parseAccessSessionClaims(payload);

          if (claims && transfer.jwtStrategy) {
            const user = await transfer.jwtStrategy.validate(claims);
            markVerifiedTransfer(req, user.userId);
          }
        } catch {
          /* Invalid JWT keeps the ordinary IP limiter and JwtGuard. */
        }
      }
      next();
    });
  }
  // Every thumbnail spends both an IP/subnet budget and a user budget.
  // Separate MemoryStores prevent either budget from resetting the other.
  // Other routes retain the ordinary global limiter.
  const thumbnailIpLimiter = rateLimit(getThumbnailRateLimitOptions());
  const thumbnailUserLimiter = rateLimit(
    getThumbnailUserRateLimitOptions(transfer?.jwtService),
  );

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (isThumbnailRequest(req)) {
      return thumbnailIpLimiter(req, res, next);
    }
    next();
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (isThumbnailRequest(req)) {
      return thumbnailUserLimiter(req, res, next);
    }
    next();
  });

  // The mounted prefix uses Express's route matching, including case aliases.
  const consumeViewerBudget = createViewerRequestBudget();
  const admittedViewerRequests = new WeakSet<Request>();
  app.use("/api/v1/viewer", (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "private, no-store");
    const retryAfter = consumeViewerBudget(thumbnailClientKey(req));
    if (retryAfter > 0) {
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({ statusCode: 429, message: "Too many viewer requests" });
      return;
    }
    admittedViewerRequests.add(req);
    next();
  });

  app.use(
    "/api/v1",
    rateLimit({
      ...getGlobalRateLimitOptions(),
      skip: (req: Request) =>
        hasVerifiedTransfer(req) || isThumbnailRequest(req) || admittedViewerRequests.has(req),
    }),
  );

  // Один MemoryStore и один бюджет для нового и совместимого поиска.
  const searchLimiter = rateLimit(getSearchRateLimitOptions(transfer?.jwtService));
  app.use((req: Request, res: Response, next: NextFunction) => {
    const pathname = req.path;
    const legacy = /^\/api\/v1\/files\/?$/i.test(pathname) &&
      Object.prototype.hasOwnProperty.call(req.query, "search");
    if ((req.method === "GET" || req.method === "HEAD") &&
        (/^\/api\/v1\/files\/search\/?$/i.test(pathname) || legacy)) {
      return searchLimiter(req, res, next);
    }
    next();
  });

  app.use("/api/v1/auth", rateLimit(getAuthRateLimitOptions()));

  // Default IP keys and expiring in-memory stores: single-process protection.
  // Multiple replicas need a shared store; never key the store by share tokens.
  app.use(
    "/api/v1/sharing/public",
    rateLimit({ ...getPublicSharingRateLimitOptions(), skip: hasVerifiedPublicTransfer }),
  );
  // Per-token limiter: same IP can't exhaust one token across many IPs, and
  // many IPs can't exhaust one token. Raw token is SHA-256 digested — never
  // stored as key. Applied AFTER the IP limiter so both protections hold.
  app.use(
    "/api/v1/sharing/public",
    rateLimit({ ...getPublicSharingTokenRateLimitOptions(), skip: hasVerifiedPublicTransfer }),
  );
  // Children and download also verify passwords. Share one budget across all routes and
  // all tokens, including passwordless downloads, before body parsing occurs.
  app.use(
    [
      "/api/v1/sharing/public/:token/verify",
      "/api/v1/sharing/public/:token/download",
      "/api/v1/sharing/public/:token/children",
      "/api/v1/sharing/public/:token/upload-authorizations",
    ],
    rateLimit(getPublicSharingAttemptRateLimitOptions()),
  );
  // Per-token attempt limiter: 10/min per token across verify/download/children,
  // independent of IP. Prevents multi-IP abuse of a single share link's
  // password/quota. Applied AFTER the IP attempt limiter — both must pass.
  app.use(
    [
      "/api/v1/sharing/public/:token/verify",
      "/api/v1/sharing/public/:token/download",
      "/api/v1/sharing/public/:token/children",
      "/api/v1/sharing/public/:token/upload-authorizations",
    ],
    rateLimit(getPublicSharingAttemptTokenRateLimitOptions()),
  );
}
