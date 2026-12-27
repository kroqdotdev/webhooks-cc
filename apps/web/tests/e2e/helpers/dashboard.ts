import { expect, type Locator, type Page } from "@playwright/test";
import { signInTestUser, type TestUser } from "./auth";

/** The dashboard renders the list and the detail for desktop and phones; only one shows. */
export function shown(locator: Locator): Locator {
  return locator.filter({ visible: true });
}

/** Signs in on the endpoint's dashboard, and waits until it shows the endpoint by `name`. */
export async function openEndpoint(page: Page, user: TestUser, slug: string, name: string) {
  await signInTestUser(page, user, `/dashboard?endpoint=${slug}`);
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible({ timeout: 15000 });
}

/** Opens the endpoint's Settings and returns the card named `section`. */
export async function openSettings(page: Page, section: string): Promise<Locator> {
  await page
    .getByRole("navigation", { name: "Endpoint" })
    .getByRole("button", { name: "Settings" })
    .click();
  const region = page.getByRole("region", { name: section });
  await expect(region).toBeVisible();
  return region;
}
