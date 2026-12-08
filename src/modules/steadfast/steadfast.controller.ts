import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '../../common/guards/auth.guard.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import {
  CurrentUser,
  type JwtUser,
} from '../../common/decorators/current-user.decorator.js';
import { UuidParamPipe } from '../../common/pipes/uuid-param.pipe.js';
import { Permission } from '../operations/permissions.js';
import { SteadfastService } from './steadfast.service.js';

@Controller('admin/steadfast')
@UseGuards(AuthGuard, RolesGuard)
@Roles('admin')
export class SteadfastController {
  constructor(private readonly steadfast: SteadfastService) {}

  @Get()
  @Permission('orders.read')
  summary() {
    return this.steadfast.summary();
  }

  @Post('sync')
  @HttpCode(200)
  @Permission('shipments.manage')
  syncAll(@CurrentUser() u: JwtUser) {
    return this.steadfast.syncAll(u.id);
  }

  @Post('orders/:id')
  @Permission('shipments.manage')
  send(@CurrentUser() u: JwtUser, @Param('id', UuidParamPipe) id: string) {
    return this.steadfast.send(id, u.id);
  }

  @Post('orders/:id/track')
  @HttpCode(200)
  @Permission('shipments.manage')
  track(@CurrentUser() u: JwtUser, @Param('id', UuidParamPipe) id: string) {
    return this.steadfast.track(id, u.id);
  }
}

/** Public endpoint Steadfast calls on every parcel update. */
@Controller('webhooks/steadfast')
export class SteadfastWebhookController {
  constructor(private readonly steadfast: SteadfastService) {}

  @Post()
  @HttpCode(200)
  receive(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    return this.steadfast.webhook(authorization, body ?? {});
  }
}
