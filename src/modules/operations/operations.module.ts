import { OperationsCronController } from './operations.cron.controller.js';
import { Module } from '@nestjs/common';
import {
  OperationsController,
  CustomerOperationsController,
} from './operations.controller.js';
import { OperationsService } from './operations.service.js';
import {
  SteadfastController,
  SteadfastWebhookController,
} from '../steadfast/steadfast.controller.js';
import { SteadfastService } from '../steadfast/steadfast.service.js';
import { SteadfastClient } from '../steadfast/steadfast.client.js';
@Module({
  controllers: [
    OperationsController,
    CustomerOperationsController,
    OperationsCronController,
    SteadfastController,
    SteadfastWebhookController,
  ],
  providers: [
    OperationsService,
    SteadfastService,
    { provide: SteadfastClient, useValue: new SteadfastClient() },
  ],
})
export class OperationsModule {}
