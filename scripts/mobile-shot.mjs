/* Set a phone-sized viewport before the harness captures the screenshot. */
export default async function run(page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('#feed li').length > 0, null, { timeout: 8000 });
  return {
    viewport: '390x844',
    balls: await page.locator('#feed li').count(),
    overflowX: await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
  };
}
