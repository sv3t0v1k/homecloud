import {
  Controller,
  Post,
  Get,
  Delete,
  Param,
  Query,
  ParseUUIDPipe,
  Headers,
  BadRequestException,
  Header,
  Body,
  ValidationPipe,
  HttpCode,
  HttpStatus,
  ForbiddenException,
  UseGuards,
  Request as NestRequest,
  Req,
  Res,
  UnauthorizedException,
} from "@nestjs/common";
import { Request as ExpressRequest, Response } from "express";
import { IsString, IsNotEmpty, MaxLength, IsUUID } from "class-validator";
import { AuthService, BrowserSessionTokens } from "./auth.service";
import { LoginDto } from "./dtos/login.dto";
import { ChangePasswordDto } from "./dtos/change-password.dto";
import { JwtGuard } from "./guards/jwt.guard";
import { UserInfo } from "./jwt.strategy";

class RefreshTokenDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  refreshToken!: string;
}

class LogoutDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  refreshToken!: string;
}

class BrowserSessionDto {
  @IsUUID("4")
  familyId!: string;
}

const BROWSER_REFRESH_COOKIE = "__Secure-hc_browser_refresh";
const BROWSER_COOKIE_OPTIONS = {
  httpOnly: true, secure: true, sameSite: "strict" as const,
  path: "/api/v1/auth/browser",
};

// Cookie endpoints are intentionally same-origin only; legacy API endpoints
// retain their bearer/body contract. Explicit header prevents simple form CSRF.
function browserRequest(req: ExpressRequest, res: Response) {
  res.set("Cache-Control", "private, no-store");
  const site = req.headers["sec-fetch-site"];
  const origin = req.headers.origin;
  if (req.headers["x-requested-with"] !== "HomeCloudBrowserAuth" ||
      (site !== undefined && site !== "same-origin") || typeof origin !== "string") {
    throw new ForbiddenException("Same-origin browser authentication required");
  }
  try {
    const parsed = new URL(origin);
    // Fetch Metadata is authoritative for genuine browser requests; the
    // ingress rewrites legitimate aliases to its canonical Host. Older
    // clients without Fetch Metadata need an exact Origin/Host match.
    if (parsed.protocol !== "https:" || parsed.origin !== origin || (site !== "same-origin" && parsed.host !== req.headers.host)) throw new Error();
  } catch { throw new ForbiddenException("Same-origin browser authentication required"); }
}

function browserCookie(req: ExpressRequest, required = true): string | undefined {
  const values = (req.headers.cookie ?? "").split(";").map(part => part.trim())
    .filter(part => part.startsWith(`${BROWSER_REFRESH_COOKIE}=`));
  if (values.length === 0 && !required) return undefined;
  if (values.length !== 1) throw new UnauthorizedException("Browser session unavailable");
  const value = values[0].slice(BROWSER_REFRESH_COOKIE.length + 1);
  if (!value || value.length > 1024 || !/^[A-Za-z0-9._-]+$/.test(value)) throw new UnauthorizedException("Browser session unavailable");
  return value;
}

function browserResponse(res: Response, tokens: BrowserSessionTokens) {
  res.cookie(BROWSER_REFRESH_COOKIE, tokens.refreshToken, {...BROWSER_COOKIE_OPTIONS, expires:tokens.expiresAt});
  return { accessToken: tokens.accessToken, browserSessionId: tokens.familyId };
}

@Controller("auth")
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post("register")
  @HttpCode(HttpStatus.FORBIDDEN)
  register(): never {
    // Keep the historical endpoint for a stable client error.
    // Do not validate credentials or invoke account creation.
    throw new ForbiddenException({
      code: "REGISTRATION_DISABLED",
      message: "Public registration is disabled",
    });
  }

  @Post("login")
  @HttpCode(HttpStatus.OK)
  async login(@Body(ValidationPipe) dto: LoginDto, @Headers("user-agent") agent?: string) {
    const tokens = await this.authService.login(dto.email, dto.password, ...(agent ? [agent] : []));
    return {
      message: "Login successful",
      ...tokens,
    };
  }

  @Post("refresh")
  @HttpCode(HttpStatus.OK)
  async refresh(@Body(ValidationPipe) dto: RefreshTokenDto, @Headers("user-agent") agent?: string) {
    const payload = await this.authService.verifyRefreshToken(dto.refreshToken);
    const tokens = await this.authService.refresh(
      payload.sub,
      dto.refreshToken,
      ...(agent ? [agent] : []),
    );
    return {
      message: "Token refreshed",
      ...tokens,
    };
  }

  @Post("browser/login")
  @HttpCode(HttpStatus.OK)
  async browserLogin(@Req() req: ExpressRequest, @Res({passthrough:true}) res: Response, @Body(ValidationPipe) dto: LoginDto) {
    browserRequest(req,res);
    return browserResponse(res,await this.authService.browserLogin(dto.email,dto.password,req.headers["user-agent"],browserCookie(req,false)));
  }

  @Post("browser/refresh")
  @HttpCode(HttpStatus.OK)
  async browserRefresh(@Req() req: ExpressRequest, @Res({passthrough:true}) res: Response, @Body(ValidationPipe) dto: BrowserSessionDto) {
    browserRequest(req,res);
    return browserResponse(res,await this.authService.browserRefresh(browserCookie(req)!,dto.familyId,req.headers["user-agent"]));
  }

  @Post("browser/logout")
  @HttpCode(HttpStatus.OK)
  async browserLogout(@Req() req: ExpressRequest, @Res({passthrough:true}) res: Response, @Body(ValidationPipe) dto: BrowserSessionDto) {
    browserRequest(req,res);
    await this.authService.browserLogout(browserCookie(req)!,dto.familyId);
    res.clearCookie(BROWSER_REFRESH_COOKIE,BROWSER_COOKIE_OPTIONS);
    return { message: "Logged out successfully" };
  }

  @Get("sessions")
  @Header("Cache-Control", "no-store")
  @UseGuards(JwtGuard)
  async sessions(@NestRequest() req: ExpressRequest & { user: UserInfo }, @Query("page") page?: string) {
    if (page !== undefined && (typeof page !== "string" || !/^[1-9][0-9]{0,5}$/.test(page))) {
      throw new BadRequestException("Invalid page");
    }
    return this.authService.listSessions(req.user, page === undefined ? 1 : Number(page));
  }

  @Delete("sessions/others")
  @UseGuards(JwtGuard)
  @HttpCode(HttpStatus.OK)
  async revokeOthers(@NestRequest() req: ExpressRequest & { user: UserInfo }) {
    return this.authService.revokeOtherSessions(req.user);
  }

  @Delete("sessions/:familyId")
  @UseGuards(JwtGuard)
  @HttpCode(HttpStatus.OK)
  async revokeSession(@NestRequest() req: ExpressRequest & { user: UserInfo }, @Param("familyId", new ParseUUIDPipe({ version: "4" })) familyId: string) {
    return this.authService.revokeSession(req.user, familyId.toLowerCase());
  }

  @Post("change-password")
  @UseGuards(JwtGuard)
  @HttpCode(HttpStatus.OK)
  async changePassword(
    @NestRequest() req: ExpressRequest & { user: UserInfo },
    @Body(ValidationPipe) dto: ChangePasswordDto,
  ) {
    await this.authService.changePassword(
      req.user.userId,
      dto.oldPassword,
      dto.newPassword,
      req.user.sessionVersion,
      ...(req.user.authFamilyId ? [req.user.authFamilyId] : []),
    );
    return { message: "Password changed successfully" };
  }

  @Post("logout")
  @UseGuards(JwtGuard)
  @HttpCode(HttpStatus.OK)
  async logout(
    @NestRequest() req: ExpressRequest & { user: UserInfo },
    @Body(ValidationPipe) dto: LogoutDto,
  ) {
    await this.authService.logout(
      req.user.userId,
      dto.refreshToken,
      req.user.sessionVersion,
      req.user.authFamilyId,
    );
    return { message: "Logged out successfully" };
  }
}
