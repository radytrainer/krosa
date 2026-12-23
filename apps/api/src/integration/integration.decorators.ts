import { SetMetadata } from '@nestjs/common';

export const INTEGRATION = 'ssrs:integration';

/**
 * A Follow-up integration route (docs/integration/follow-up-api.md). The request authenticates
 * ONLY with `Authorization: Bearer <shared API key>`; cookies are never read, a website session is
 * refused, and the key is refused on every other route.
 */
export const Integration = () => SetMetadata(INTEGRATION, true);
