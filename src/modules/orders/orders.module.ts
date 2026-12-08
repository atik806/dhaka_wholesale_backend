import { Module } from '@nestjs/common';
import { OrdersController } from './orders.controller.js';
import { OrdersService } from './orders.service.js';
import { ManualOrdersController } from './manual-orders.controller.js';

@Module({
  controllers: [OrdersController, ManualOrdersController],
  providers: [OrdersService],
  exports: [OrdersService],
})
export class OrdersModule {}
