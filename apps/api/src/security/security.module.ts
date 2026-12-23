import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';
import { TotpService } from './totp.service';
import { TelegramService } from './telegram.service';
import { FullBackupService } from './full-backup.service';
import { SignatureService } from './signature.service';

@Global()
@Module({
  providers: [AuditService, TotpService, TelegramService, FullBackupService, SignatureService],
  exports: [AuditService, TotpService, TelegramService, FullBackupService, SignatureService],
})
export class SecurityModule {}
