import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Post,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { AuthService } from './auth.service';
import { fail } from '../common/app-error';
import { s } from '../common/helpers';
import { requestContextStorage } from '../common/request-context';
import { clearSessionCookie, extractAuthToken, setSessionCookie } from '../security/cookies';

@Controller('api/auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  private ipOf(req: Request): string {
    const fwd = s(req.headers['x-forwarded-for']).split(',')[0].trim();
    return fwd || req.socket?.remoteAddress || '127.0.0.1';
  }

  @Post('login')
  async login(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: { username?: string; password?: string; totpCode?: string },
  ): Promise<{ ok: true; data: unknown }> {
    const result = await requestContextStorage.run({ clientIp: this.ipOf(req), user: null }, () =>
      this.auth.loginUser(body?.username, body?.password, body?.totpCode),
    );
    if (result && (result as any).ok && (result as any).token) {
      setSessionCookie(res, (result as any).token);
    }
    return { ok: true, data: result };
  }

  @Post('logout')
  async logout(
    @Headers('x-auth-token') headerToken: string | undefined,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('cookie') cookieHeader: string | undefined,
    @Body() body: { token?: string } | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true; data: unknown }> {
    const token = extractAuthToken(headerToken, authHeader, cookieHeader, body?.token);
    const data = await this.auth.logoutUser(token);
    clearSessionCookie(res);
    return { ok: true, data };
  }

  @Get('me')
  async me(
    @Headers('x-auth-token') headerToken: string | undefined,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('cookie') cookieHeader: string | undefined,
  ): Promise<{ ok: true; data: unknown }> {
    const token = extractAuthToken(headerToken, authHeader, cookieHeader);
    const user = await this.auth.getSessionUser(token);
    return { ok: true, data: user };
  }

  @Post('profile-photo')
  @UseInterceptors(FileInterceptor('file'))
  async uploadProfilePhoto(
    @Headers('x-auth-token') headerToken: string | undefined,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('cookie') cookieHeader: string | undefined,
    @UploadedFile() file?: Express.Multer.File,
    @Body() body?: { dataUrl?: string },
  ): Promise<{ ok: true; data: unknown }> {
    const token = extractAuthToken(headerToken, authHeader, cookieHeader);
    if (file && file.buffer) {
      const res = await this.auth.saveProfilePhotoBuffer(token, file.buffer);
      return { ok: true, data: res };
    }
    if (body && typeof body.dataUrl === 'string') {
      const res = await this.auth.saveProfilePhoto(token, body.dataUrl);
      return { ok: true, data: res };
    }
    fail('Tidak ada foto profil yang dikirim.');
  }

  @Delete('profile-photo')
  async deleteProfilePhoto(
    @Headers('x-auth-token') headerToken: string | undefined,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('cookie') cookieHeader: string | undefined,
  ): Promise<{ ok: true; data: unknown }> {
    const token = extractAuthToken(headerToken, authHeader, cookieHeader);
    const res = await this.auth.saveProfilePhoto(token, '');
    return { ok: true, data: res };
  }
}
