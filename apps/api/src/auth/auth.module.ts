import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { IpThrottleGuard, UserThrottleGuard } from '../common/throttle.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { AuthGuard } from './guards/auth.guard.js';
import { CsrfGuard } from './guards/csrf.guard.js';
import { MustChangePasswordGuard } from './guards/must-change-password.guard.js';
import { PermissionsGuard } from './guards/permissions.guard.js';
import { LiveSlots } from './live-slots.js';
import { LiveService } from './live.service.js';
import { LoginLockout } from './login-lockout.js';
import { RateLimiter } from './login-rate-limiter.js';
import { PasswordService } from './password.service.js';
import { SessionEvents } from './session-events.js';
import { SessionService } from './session.service.js';
import { TokenService } from './token.service.js';
import { IntegrationAuth } from '../integration/integration-auth.js';

/**
 * Global guards run in registration order:
 * IpThrottle (before any auth work) → Auth (who) → UserThrottle → Csrf (request integrity) →
 * MustChangePassword → Permissions (what).
 */
@Global()
@Module({
  controllers: [AuthController],
  providers: [
    AuthService,
    PasswordService,
    SessionService,
    SessionEvents,
    LiveSlots,
    LiveService,
    TokenService,
    IntegrationAuth,
    RateLimiter,
    LoginLockout,
    { provide: APP_GUARD, useClass: IpThrottleGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: UserThrottleGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useClass: MustChangePasswordGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
  ],
  exports: [
    AuthService,
    PasswordService,
    SessionService,
    TokenService,
    IntegrationAuth,
    RateLimiter,
    LoginLockout,
  ],
})
export class AuthModule {}
