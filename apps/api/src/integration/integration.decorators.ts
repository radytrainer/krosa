import { SetMetadata } from '@nestjs/common';

export const INTEGRATION = 'ssrs:integration';

/**
 * An integration route (docs/integration/sits-student-sync.md). The request authenticates
 * ONLY with `Authorization: Bearer <shared API key>`; cookies are never read, a website session is
 * refused, and the key is refused on every other route.
 */
export const Integration = () => SetMetadata(INTEGRATION, true);
