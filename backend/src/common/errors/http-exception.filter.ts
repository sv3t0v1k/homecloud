import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  NotFoundException,
} from "@nestjs/common";
import { Request } from "express";
import { requestContext } from "../observability/request-context";

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse();
    const request = ctx.getRequest<Request>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const message =
      exception instanceof HttpException
        ? exception.message
        : "Internal server error";

    const context = requestContext.getStore();
    if (context)
      context.errorClass =
        exception instanceof HttpException
          ? [
              "BadRequestException",
              "UnauthorizedException",
              "ForbiddenException",
              "NotFoundException",
              "ConflictException",
              "ServiceUnavailableException",
              "InternalServerErrorException",
            ].includes(exception.constructor.name)
            ? exception.constructor.name
            : "HttpException"
          : "Error";
    const details =
      exception instanceof HttpException ? exception.getResponse() : undefined;
    const checks =
      typeof details === "object" && details !== null && "checks" in details
        ? (details as { checks: unknown }).checks
        : undefined;
    // Forward only explicitly approved status/code combinations.
    // Never forward arbitrary metadata, credentials or internal codes.
    const allowedCodes: Readonly<Record<number, readonly string[]>> = {
      [HttpStatus.BAD_REQUEST]: ["VALIDATION_ERROR", "INVALID_QUOTA", "VIDEO_THUMBNAIL_RANGE_REQUIRED"],
      [HttpStatus.UNAUTHORIZED]: ["UNAUTHORIZED"],
      [HttpStatus.FORBIDDEN]: ["REGISTRATION_DISABLED", "ADMIN_REQUIRED"],
      [HttpStatus.NOT_FOUND]: ["USER_NOT_FOUND"],
      [HttpStatus.CONFLICT]: [
        "EMAIL_ALREADY_EXISTS",
        "QUOTA_BELOW_COMMITMENTS",
        "LAST_ACTIVE_ADMIN",
        "CANNOT_DELETE_SELF",
        "USER_RECOVERY_REQUIRED",
        "SESSION_UPGRADE_REQUIRED",
        "USER_STORAGE_OPERATIONS_ACTIVE",
        "NFS_APPEND_NAME_EXISTS",
      ],
      [HttpStatus.TOO_MANY_REQUESTS]: ["NFS_APPEND_BUSY"],
      [HttpStatus.SERVICE_UNAVAILABLE]: ["STORAGE_ACCOUNTING_UNAVAILABLE", "UPLOAD_MAINTENANCE_PAUSED", "SSD_UPLOAD_ADMISSION_PAUSED", "SSD_FINALIZATION_BUSY"],
    };

    const adminUserRequest = /^\/api\/v1\/admin\/users(?:\/|$)/i.test(
      request.path ?? "",
    );

    const requestedCode =
      typeof details === "object" &&
      details !== null &&
      "code" in details &&
      typeof details.code === "string"
        ? details.code
        : undefined;

    // Only the authenticated, exact owner status route may distinguish an
    // absent journal entry. The service emits this typed exception after both
    // owner/target authority checks; ordinary hidden-resource 404 stays opaque.
    const nfsAppendAbsent =
      exception instanceof NotFoundException &&
      status === HttpStatus.NOT_FOUND &&
      requestedCode === "NFS_APPEND_OPERATION_ABSENT" &&
      request.method === "GET" &&
      Boolean(request.user) &&
      /^\/api\/v1\/external-libraries\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/folders\/[a-f0-9]{64}\/nfs-append\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request.path ?? "");
    const nasAdminPath = /^\/api\/v1\/external-libraries\/admin\/nas(?:\/(?:probe|activate|cancel))?$/.test(request.path ?? "");
    // These condition codes describe a private operator policy/receipt. Never
    // expand the global error-code vocabulary for ordinary or guest endpoints.
    const nasActionCodes: Readonly<Record<number, readonly string[]>> = {
      [HttpStatus.BAD_REQUEST]: ["INVALID_SOURCE"],
      [HttpStatus.FORBIDDEN]: ["ADDRESS_NOT_ALLOWED"],
      [HttpStatus.CONFLICT]: ["HOST_BUSY", "STALE_RECEIPT"],
      [HttpStatus.SERVICE_UNAVAILABLE]: ["POLICY_DISABLED", "UNAVAILABLE"],
    };
    const nasActionCode = nasAdminPath && request.method === "POST" && Boolean(request.user) &&
      !request.path?.endsWith("/nas") && requestedCode !== undefined &&
      nasActionCodes[status]?.includes(requestedCode);
    const adminPrivateShareCode = Boolean(request.user) && status === HttpStatus.CONFLICT &&
      ((request.method === "DELETE" && requestedCode === "PRIVATE_SHARES_ACTIVE" &&
        /^\/api\/v1\/admin\/users\/[1-9][0-9]*$/.test(request.path ?? "")) ||
       (request.method === "POST" && requestedCode === "ADMIN_CONFIRMATION_MISMATCH" &&
        /^\/api\/v1\/admin\/users\/[1-9][0-9]*\/private-shares\/revoke-all$/.test(request.path ?? "")));
    const safeCode =
      requestedCode !== undefined &&
      (allowedCodes[status]?.includes(requestedCode) || nfsAppendAbsent || nasActionCode || adminPrivateShareCode)
        ? requestedCode
        : adminUserRequest && status === HttpStatus.UNAUTHORIZED
          ? "UNAUTHORIZED"
          : undefined;

    const safeChecks =
      checks && typeof checks === "object"
        ? Object.fromEntries(
            ["database", "storage"]
              .filter((key) =>
                ["ok", "unavailable"].includes(
                  (checks as Record<string, string>)[key],
                ),
              )
              .map((key) => [key, (checks as Record<string, string>)[key]]),
          )
        : undefined;

    const privateLibraryCapability =
      /^\/api\/v1\/(external-library-guest|external-library-downloads)(?:\/|$)/i.exec(
        request.path ?? "",
      );
    if (privateLibraryCapability || nasAdminPath || (adminUserRequest && request.path?.includes("/private-shares"))) {
      response.setHeader("Cache-Control", "private, no-store");
      response.setHeader("Referrer-Policy", "no-referrer");
    }

    response.status(status).json({
      statusCode: status,
      ...(safeCode ? { code: safeCode } : {}),
      ...(safeChecks ? { checks: safeChecks } : {}),
      message,
      timestamp: new Date().toISOString(),
      // Administrative query parameters may contain user-supplied
      // search terms or unexpected fields. Do not reflect them.
      path: privateLibraryCapability
        ? `/api/v1/${privateLibraryCapability[1]}/[redacted]`
        : adminUserRequest || nasAdminPath
          ? request.path
          : request.url,
    });
  }
}
