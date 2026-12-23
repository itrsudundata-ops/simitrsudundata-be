import { forwardRef, Module } from '@nestjs/common';
import { PicService } from './pic.service';
import { SimgosCryptoService } from '../../common/simgos-crypto.service';
import { TicketsModule } from '../tickets/tickets.module';
import { PortalModule } from '../portal/portal.module';

@Module({
  imports: [forwardRef(() => TicketsModule), forwardRef(() => PortalModule)],
  providers: [PicService, SimgosCryptoService],
  exports: [PicService, SimgosCryptoService],
})
export class PicModule {}
