import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './prisma/prisma.module';
import { RealtimeModule } from './realtime/realtime.module';
import { AuthModule } from './auth/auth.module';
import { StorageModule } from './storage/storage.module';
import { TicketsModule } from './modules/tickets/tickets.module';
import { PortalModule } from './modules/portal/portal.module';
import { PicModule } from './modules/pic/pic.module';
import { MasterModule } from './modules/master/master.module';
import { KpiModule } from './modules/kpi/kpi.module';
import { LogbookModule } from './modules/logbook/logbook.module';
import { EvalModule } from './modules/eval/eval.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { KbModule } from './modules/kb/kb.module';
import { OpsModule } from './modules/ops/ops.module';
import { SecurityModule } from './security/security.module';
import { RpcController } from './rpc.controller';
import { ExportController } from './export.controller';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    PrismaModule,
    SecurityModule,
    RealtimeModule,
    AuthModule,
    StorageModule,
    TicketsModule,
    PortalModule,
    PicModule,
    MasterModule,
    KpiModule,
    LogbookModule,
    EvalModule,
    InventoryModule,
    KbModule,
    OpsModule,
  ],
  controllers: [RpcController, ExportController],
})
export class AppModule {}
