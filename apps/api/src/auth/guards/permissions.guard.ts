import {
  ForbiddenException,
  Injectable,
  Logger,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Permission } from '@ssrs/shared';
import type { Request } from 'express';
import { ANY_AUTHENTICATED, IS_PUBLIC, REQUIRED_PERMISSIONS } from '../decorators.js';
import { INTEGRATION } from '../../integration/integration.decorators.js';

/**
 * Global guard #4: permission-based access, deny by default. A non-public route without
 * @RequirePermission or @Authenticated is a configuration error and is refused rather than silently opened.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  private readonly logger = new Logger(PermissionsGuard.name);

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = context.switchToHttp().getRequest<Request>();
    // Integration routes: the API key only, never a website session.
    if (this.reflector.getAllAndOverride<boolean>(INTEGRATION, targets)) {
      if (req.integration && !req.user) return true;
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Access denied' });
    }
    // Defence in depth: an integration principal never reaches any other route.
    if (req.integration) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Access denied' });
    }
    const user = req.user;
    if (!user) throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Access denied' });

    const required = this.reflector.getAllAndOverride<Permission[] | undefined>(
      REQUIRED_PERMISSIONS,
      targets,
    );
    if (required) {
      if (required.some((p) => user.permissions.has(p))) return true;
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Access denied' });
    }
    if (this.reflector.getAllAndOverride<boolean>(ANY_AUTHENTICATED, targets)) return true;

    this.logger.error(`Route ${req.method} ${req.path} has no access policy; request denied`);
    throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Access denied' });
  }
}
