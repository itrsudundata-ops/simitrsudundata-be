import { forwardRef, Module } from '@nestjs/common';
import { TicketsService } from './tickets.service';
import { PicModule } from '../pic/pic.module';

@Module({
  imports: [forwardRef(() => PicModule)],
  providers: [TicketsService],
  exports: [TicketsService],
})
export class TicketsModule {}
