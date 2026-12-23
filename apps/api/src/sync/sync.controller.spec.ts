import type { Permission } from '@ssrs/shared';
import type { Request } from 'express';
import type { AuthUser } from '../auth/auth.types.js';
import { SyncController } from './sync.controller.js';
import type { RequestSyncDto } from './sync.dto.js';
import type { SyncService } from './sync.service.js';

const user = (...permissions: Permission[]) =>
  ({ userId: 'u', permissions: new Set(permissions) }) as unknown as AuthUser;
const dto = (releaseAfterSync?: boolean) =>
  ({ scope: 'ALL', releaseAfterSync }) as unknown as RequestSyncDto;

describe('POST /admin/sync with releaseAfterSync', () => {
  const request = vi.fn<() => { jobId: string }>(() => ({ jobId: 'job' }));
  const controller = new SyncController({ request } as unknown as SyncService);
  const req = { headers: {}, get: () => undefined } as unknown as Request;

  beforeEach(() => request.mockClear());

  it('needs scores.release besides sync.run', () => {
    expect(() => controller.request(dto(true), user('sync.run'), req)).toThrow('Access denied');
    expect(request).not.toHaveBeenCalled();
    controller.request(dto(true), user('sync.run', 'scores.release'), req);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('needs only sync.run without a release', () => {
    controller.request(dto(false), user('sync.run'), req);
    controller.request(dto(), user('sync.run'), req);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
