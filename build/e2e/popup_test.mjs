// E2E popup: открывает popup.html в Chromium с расширением, жмёт «Проверить связь»,
// ждёт зелёный ответ от клиента. Проверяет фикс «клиент не ответил».
import { chromium } from 'playwright';

const extDir = '/home/z/my-project/download/deep_ext/build/ext_stage';

const ctx = await chromium.launchPersistentContext('/tmp/pw-profile-popup', {
  headless: false,
  args: [
    '--disable-extensions-except=' + extDir,
    '--load-extension=' + extDir,
    '--no-first-run',
    '--no-default-browser-check'
  ]
});

let [sw] = ctx.serviceWorkers();
if (!sw) sw = await new Promise((res) => ctx.on('serviceworker', res));
const base = sw.url().replace(/background\.js$/, '');
console.log('EXT_BASE:', base);

const page = await ctx.newPage();
await page.goto(base + 'popup.html');
await page.click('#test');

try {
  await page.waitForFunction(
    () => {
      const el = document.getElementById('test-result');
      return el && el.textContent && !el.textContent.includes('проверяем');
    },
    { timeout: 15000 }
  );
  const txt = await page.evaluate(() => document.getElementById('test-result').textContent);
  console.log('POPUP_RESULT:', txt);
  const ok = txt.includes('связь клиент');
  console.log(ok ? 'POPUP_E2E_PASSED' : 'POPUP_E2E_FAILED');
  process.exit(ok ? 0 : 1);
} catch (e) {
  const txt = await page.evaluate(() => document.getElementById('test-result')?.textContent || '(пусто)');
  console.log('POPUP_RESULT (timeout):', txt);
  console.log('POPUP_E2E_FAILED');
  process.exit(1);
}
