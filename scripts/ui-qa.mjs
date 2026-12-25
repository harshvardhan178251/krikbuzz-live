/* Browser smoke test: sign in -> predict -> ask -> chat -> board.
   Run: node <browser-skill>/browser.mjs http://localhost:3000 --script ./scripts/ui-qa.mjs */
export default async function run(page) {
  const out = {};

  await page.locator('#auth-button').click();
  await page.locator('#auth-email').fill('fan1@krikbuzz.local');
  await page.locator('#auth-password').fill('fan123');
  await page.locator('#auth-submit').click();
  await page.waitForFunction(() => document.getElementById('auth-modal').hidden === true, null, { timeout: 5000 });
  out.signedInAs = await page.locator('#auth-button').textContent();

  await page.locator('[data-tab="predict"]').click();
  await page.waitForFunction(() => !document.getElementById('predict-over-label').textContent.includes('—'));
  out.openOver = await page.locator('#predict-over-label').textContent();
  out.bucketEnabled = await page.locator('.bucket').first().isEnabled();
  await page.locator('.bucket').first().click();
  await page.waitForFunction(() => document.getElementById('predict-result').textContent.length > 0);
  out.predictionResult = await page.locator('#predict-result').textContent();

  await page.locator('[data-tab="ask"]').click();
  await page.locator('#ask-input').fill('Who is the top scorer?');
  await page.locator('#ask-form button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('#ask-answer .answer-card'));
  out.answer = await page.locator('#ask-answer .answer-card p').textContent();

  await page.locator('[data-tab="chat"]').click();
  await page.locator('#chat-input').fill('What a brilliant shot!');
  await page.locator('#chat-send').click();
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.chat-text')].some((n) => n.textContent === 'What a brilliant shot!'), null, { timeout: 5000 });
  out.chatPosted = true;

  await page.locator('[data-tab="scorecard"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#full-scorecard table').length > 0);
  out.scorecardTables = await page.locator('#full-scorecard table').count();

  await page.locator('[data-tab="insights"]').click();
  await page.waitForFunction(() => document.querySelector('#wp-pct-a').textContent.includes('%'));
  out.winProbability = `${await page.locator('#wp-pct-a').textContent()} / ${await page.locator('#wp-pct-b').textContent()}`;
  out.momentumLabel = await page.locator('#momentum-label').textContent();
  out.wagonShots = await page.locator('#wagon-wheel circle').count();
  out.pitchDots = await page.locator('#pitch-map circle').count();
  out.alertPrefs = await page.locator('#alert-prefs input[type=checkbox]').count();

  await page.locator('[data-tab="board"]').click();
  out.boardRows = await page.locator('#board-body tr').count();
  out.activeTab = await page.locator('.tab.is-active').textContent();
  return out;
}
