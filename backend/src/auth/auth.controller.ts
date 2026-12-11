import {
  Controller,
  Post,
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
  async login(@Body(ValidationPipe) dto: LoginDto) {
    const tokens = await this.authService.login(dto.email, dto.password);
    return {
      message: "Login successful",
      ...tokens,
    };
  }

  @Post("refresh")
  @HttpCode(HttpStatus.OK)
  async refresh(@Body(ValidationPipe) dto: RefreshTokenDto) {
    const payload = await this.authService.verifyRefreshToken(dto.refreshToken);
    const tokens = await this.authService.refresh(
      payload.sub,
      dto.refreshToken,
    );
    return {
      message: "Token refreshed",
      ...tokens,
    };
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
