import type { Page } from '@playwright/test';

// Parts of the page that appear only when asked for. Tests ask as a person would.

/** Opens the option to pass codes as text, for a device without a usable camera. */
export async function showTextEntry(page: Page): Promise<void> {
  const toggle = page.getByTestId('text-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
}

/** Opens the list of paired devices. */
export async function showPaired(page: Page): Promise<void> {
  const open = await page.locator('#paired').evaluate((list) => (list as HTMLDetailsElement).open);
  if (!open) await page.getByTestId('paired-toggle').click();
}
