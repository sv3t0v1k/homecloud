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
} from "@nestjs/common";
import { Request as ExpressRequest } from "express";
import { IsString, IsNotEmpty, MaxLength } from "class-validator";
import { AuthService } from "./auth.service";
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
