import { forwardRef, Module } from '@nestjs/common';
import { InventoryCoreService } from './inventory-core.service';
import { InventoryNetworkService } from './inventory-network.service';
import { InventoryService } from './inventory.service';
import { ExcelService } from '../../common/excel.service';
import { TicketsModule } from '../tickets/tickets.module';

@Module({
  imports: [forwardRef(() => TicketsModule)],
  providers: [InventoryCoreService, InventoryNetworkService, InventoryService, ExcelService],
  exports: [InventoryCoreService, InventoryNetworkService, InventoryService, ExcelService],
})
export class InventoryModule {}
