import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { Authenticated, CurrentUser, RequirePermission } from '../../src/auth/decorators.js';
import type { AuthUser } from '../../src/auth/auth.types.js';

/** Routes that exist only in tests, to exercise the global guards. */
@Controller('test')
export class TestRoutesController {
  @Get('admin')
  @RequirePermission('generations.read')
  admin() {
    return { ok: true };
  }

  @Get('student')
  @RequirePermission('results.own.read')
  student(@CurrentUser() user: AuthUser) {
    return { ok: true, userId: user.userId };
  }

  @Get('any')
  @Authenticated()
  any() {
    return { ok: true };
  }

  /** Deliberately missing an access policy: must be denied. */
  @Get('unannotated')
  unannotated() {
    return { ok: true };
  }

  @Post('mutate')
  @Authenticated()
  @HttpCode(200)
  mutate() {
    return { ok: true };
  }
}
