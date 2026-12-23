import { ApiError } from '@/lib/api';

/** Refusals of the account actions, in plain words. */
const MESSAGES: Record<string, string> = {
  USERNAME_TAKEN: 'This username is already used, or reads like a student ID. Choose another one.',
  SELF_CHANGE:
    'You cannot do this to your own account. To change your password, open Account. For anything else, ask another Admin.',
  LAST_ADMIN:
    'This is the last active Admin. Give another active account the Admin role first, then try again.',
  ACCOUNT_DISABLED: 'This account is disabled. Enable it first, then reset the password.',
};

/** Runs an account request; a known refusal is thrown again with its plain message. */
export async function withPlainErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const message = error instanceof ApiError ? MESSAGES[error.code] : undefined;
    if (!(error instanceof ApiError) || !message) throw error;
    throw new ApiError(
      error.status,
      error.code,
      message,
      error.details,
      error.requestId,
      error.data,
    );
  }
}
