import { expect, test } from '@playwright/test';
import { png } from '../../support/files.js';
import { E2E } from '../../support/stack.js';

/** The signature preview shares its image component with the follow-up photo since Phase 3. */
test('the signature preview shows the stored image, and the new one after a replacement', async ({
  page,
}) => {
  await page.goto('/login');
  await page.getByLabel(/Username or student ID/).fill(E2E.managerUser);
  await page.locator('input[name=password]').fill(E2E.managerPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await page.goto('/admin/transcript-settings');
  const preview = page.getByRole('img', { name: 'Current signature' });
  for (const [size, button] of [
    [120, 'Upload signature'],
    [80, 'Replace signature'],
  ] as const) {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: button }).click();
    await (
      await chooser
    ).setFiles({ name: 's.png', mimeType: 'image/png', buffer: png(size, [0, 0, 90]) });
    await expect(preview).toHaveJSProperty('naturalWidth', size);
  }
  await page.reload();
  await expect(preview).toHaveJSProperty('naturalWidth', 80);
});
