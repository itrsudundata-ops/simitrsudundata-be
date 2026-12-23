import { forwardRef, Module } from '@nestjs/common';
import { PortalService } from './portal.service';
import { TicketsModule } from '../tickets/tickets.module';
import { PicModule } from '../pic/pic.module';

@Module({
  imports: [forwardRef(() => TicketsModule), forwardRef(() => PicModule)],
  providers: [PortalService],
  exports: [PortalService],
})
export class PortalModule {}
