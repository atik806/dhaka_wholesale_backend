import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OrdersService } from './orders.service.js';
import { AuthGuard } from '../../common/guards/auth.guard.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { Permission } from '../operations/permissions.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import type { JwtUser } from '../../common/decorators/current-user.decorator.js';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe.js';
import {
  ManualOrderSchema,
  type ManualOrderDto,
} from './dto/manual-order.dto.js';

@ApiTags('Admin')
@Controller('admin/orders')
export class ManualOrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @Post('manual')
  @UseGuards(AuthGuard, RolesGuard)
  @Roles('admin')
  @Permission('orders.manage')
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Record an order taken by phone, Facebook, Messenger, WhatsApp or in person',
  })
  async create(
    @CurrentUser() user: JwtUser,
    @Body(new ZodValidationPipe(ManualOrderSchema)) dto: ManualOrderDto,
  ) {
    return this.ordersService.createManualOrder(dto, user.id);
  }
}
