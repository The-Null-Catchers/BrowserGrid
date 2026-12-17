// Portfolio walkthrough: a responsive defect that fails at one viewport of a matrix run.
// A real browser drives the production UI against the real Compose API, queue, worker,
// sandbox and object storage. Nothing is intercepted or fabricated.
const {test, expect} = require('../../runtimes/node_modules/@playwright/test');
const {randomUUID} = require('node:crypto');
const {writeFileSync} = require('node:fs');

const checkout = layout => `import {test,expect} from '@playwright/test';
test('checkout fits the viewport',async({page})=>{
  await page.goto('http://fixture-app:8080/responsive${layout === 'fluid' ? '?layout=fluid' : ''}');
  await expect(page.getByRole('status')).toHaveText('Network request complete');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(overflow, 'RESPONSIVE_DEFECT: page overflows the viewport horizontally (px)').toBe(0);
  await expect(page.getByRole('button',{name:'Pay now'})).toBeInViewport({ratio:1});
});`;

const MOBILE = 'chromium · mobile 390 × 844';
const DESKTOP = 'chromium · desktop 1440 × 900';

async function signUp(page) {
  await page.goto('/');
  await page.getByRole('button', {name: 'New to BrowserGrid? Create an account'}).click();
  await page.getByLabel('Email', {exact: true}).fill(`responsive-${randomUUID()}@example.test`);
  await page.getByLabel('Password', {exact: true}).fill(randomUUID() + '-secure');
  await page.getByRole('button', {name: 'Create account', exact: true}).click();
  page.once('dialog', dialog => dialog.accept(`Responsive ${randomUUID().slice(0, 8)}`));
  await page.getByRole('button', {name: 'Create workspace', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Workspace overview'})).toBeVisible();
  page.once('dialog', dialog => dialog.accept('Checkout fixture'));
  await page.getByRole('button', {name: 'Create project', exact: true}).click();
  await expect(page.getByRole('button', {name: 'New run', exact: true})).toBeEnabled();
}

async function startMatrixRun(page, code) {
  await page.getByRole('button', {name: 'New run', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Configure a run'});
  await dialog.getByLabel('Test code').fill(code);
  const viewports = dialog.getByRole('group', {name: 'Viewports'});
  await expect(viewports.getByLabel('Desktop · 1440 × 900')).toBeChecked();
  await viewports.getByLabel('Mobile · 390 × 844').check();
  const created = page.waitForResponse(response =>
    response.url().endsWith('/api/v1/runs') && response.request().method() === 'POST');
  await dialog.getByRole('button', {name: 'Start browser run'}).click();
  const response = await created;
  expect(response.status()).toBe(201);
  await expect(dialog).toBeHidden();
  return (await response.json()).id;
}

async function fetchArtifact(request, artifact) {
  const signed = await request.get(`/api/v1/artifacts/${artifact.id}/download`);
  expect(signed.status()).toBe(200);
  const object = await request.get((await signed.json()).url);
  expect(object.status()).toBe(200);
  return object.body();
}

test('responsive defect fails at one viewport, carries its evidence and passes after the fix', async ({page, browser}, info) => {
  test.setTimeout(600000);
  await signUp(page);

  // 1. The defective layout fails only on the mobile job of a desktop × mobile matrix.
  const failedRunId = await startMatrixRun(page, checkout('fixed'));
  await expect(page.getByRole('status', {name: 'Run status'})).toHaveText(/failed/i, {timeout: 180000});
  const failedRun = await (await page.request.get(`/api/v1/runs/${failedRunId}`)).json();
  const mobile = failedRun.jobs.find(job => job.viewport.name === 'mobile');
  const desktop = failedRun.jobs.find(job => job.viewport.name === 'desktop');
  expect(mobile.status).toBe('failed');
  expect(desktop.status).toBe('passed');

  await page.getByRole('button', {name: /^Tests/}).click();
  const failedRow = page.locator('.testRow').filter({hasText: MOBILE});
  const passedRow = page.locator('.testRow').filter({hasText: DESKTOP});
  await expect(failedRow.locator('.badge')).toHaveText(/failed/i);
  await expect(failedRow.locator('.failure')).toContainText('RESPONSIVE_DEFECT');
  await expect(passedRow.locator('.badge')).toHaveText(/passed/i);
  await page.screenshot({path: info.outputPath('responsive-failure-tests.png'), fullPage: true});

  await page.getByRole('button', {name: 'Logs', exact: true}).click();
  await expect(page.getByRole('log', {name: 'Execution events'})).toContainText(MOBILE);

  // 2. The failing job's screenshot, trace, console and network logs exist and match it.
  const artifacts = await (await page.request.get(`/api/v1/runs/${failedRunId}/artifacts`)).json();
  const mobileArtifacts = artifacts.filter(artifact => artifact.job_id === mobile.id);
  const pick = predicate => {
    const found = mobileArtifacts.find(predicate);
    expect(found, `missing artifact in ${mobileArtifacts.map(a => a.name).join(', ')}`).toBeTruthy();
    return found;
  };
  const screenshot = pick(a => a.kind === 'screenshot');
  const trace = pick(a => a.kind === 'trace');
  const consoleLog = pick(a => a.name.endsWith('console.json'));
  const networkLog = pick(a => a.name.endsWith('network.json'));

  const png = await fetchArtifact(page.request, screenshot);
  expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect(png.readUInt32BE(16)).toBe(390);
  const traceZip = await fetchArtifact(page.request, trace);
  expect(traceZip.subarray(0, 2).toString()).toBe('PK');
  const consoleText = (await fetchArtifact(page.request, consoleLog)).toString();
  expect(consoleText).toContain('responsive fixture layout=fixed width=390');
  const networkText = (await fetchArtifact(page.request, networkLog)).toString();
  expect(networkText).toContain('/api/data');
  writeFileSync(info.outputPath('responsive-mobile-screenshot.png'), png);
  writeFileSync(info.outputPath('responsive-mobile-trace.zip'), traceZip);
  writeFileSync(info.outputPath('responsive-mobile-console.json'), consoleText);
  writeFileSync(info.outputPath('responsive-mobile-network.json'), networkText);

  await page.getByRole('button', {name: 'Screenshots', exact: true}).click();
  await page.getByRole('combobox', {name: 'Filter by browser job'}).selectOption(mobile.id);
  const card = page.locator('.mediaArtifact').first();
  await expect(card).toContainText(MOBILE);
  await card.getByRole('button', {name: 'Preview screenshot', exact: true}).click();
  await expect.poll(() => card.locator('img.screenshotPreview').evaluate(image => image.naturalWidth)).toBe(390);
  await page.screenshot({path: info.outputPath('responsive-failure-screenshot.png'), fullPage: true});

  // 3. A member of another workspace cannot read the run or any of that evidence.
  const outsider = await browser.newContext({baseURL: process.env.BG_DASHBOARD_URL || 'http://localhost:3000'});
  try {
    const origin = {Origin: process.env.BG_DASHBOARD_URL || 'http://localhost:3000'};
    expect((await outsider.request.post('/api/v1/auth/register', {
      headers: origin,
      data: {email: `outsider-${randomUUID()}@example.test`, password: randomUUID() + '-secure'}
    })).status()).toBe(201);
    expect((await outsider.request.post('/api/v1/workspaces', {headers: origin, data: {name: 'Other team'}})).status()).toBe(201);
    expect((await outsider.request.get(`/api/v1/runs/${failedRunId}`)).status()).toBe(404);
    expect((await outsider.request.get(`/api/v1/runs/${failedRunId}/artifacts`)).status()).toBe(404);
    for (const artifact of [screenshot, trace, consoleLog, networkLog]) {
      expect((await outsider.request.get(`/api/v1/artifacts/${artifact.id}/download`)).status()).toBe(404);
    }
  } finally {
    await outsider.close();
  }

  // 4. The fluid layout fixes the defect: the same matrix passes on both viewports.
  await page.getByRole('button', {name: '← All runs'}).click();
  const fixedRunId = await startMatrixRun(page, checkout('fluid'));
  await expect(page.getByRole('status', {name: 'Run status'})).toHaveText(/passed/i, {timeout: 180000});
  const fixedRun = await (await page.request.get(`/api/v1/runs/${fixedRunId}`)).json();
  expect(fixedRun.jobs.map(job => job.status)).toEqual(['passed', 'passed']);
  await page.getByRole('button', {name: /^Tests/}).click();
  await expect(page.locator('.testRow').filter({hasText: MOBILE}).locator('.badge')).toHaveText(/passed/i);
  await page.screenshot({path: info.outputPath('responsive-fixed-tests.png'), fullPage: true});

  const job = j => ({
    id: j.id, browser: j.browser, viewport: j.viewport, status: j.status,
    browser_version: j.runtime.browser_version, playwright: j.runtime.playwright,
    runtime_image: j.runtime.image, worker: j.runtime.worker,
  });
  writeFileSync(info.outputPath('responsive-evidence.json'), JSON.stringify({
    schema: 'browsergrid-responsive-evidence-v1',
    commit: process.env.BG_E2E_COMMIT || 'local',
    head_commit: process.env.BG_E2E_HEAD_COMMIT || process.env.BG_E2E_COMMIT || 'local',
    ci_run: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}` : null,
    fixture: 'fixture-app/server.cjs /responsive (defect) and /responsive?layout=fluid (fix)',
    failing_run: {id: failedRunId, status: failedRun.status, jobs: failedRun.jobs.map(job)},
    failing_job_evidence: {
      job_id: mobile.id,
      screenshot: screenshot.name, trace: trace.name, console: consoleLog.name, network: networkLog.name,
      screenshot_width_px: 390,
    },
    fixed_run: {id: fixedRunId, status: fixedRun.status, jobs: fixedRun.jobs.map(job)},
    workspace_isolation: 'another workspace member received 404 for the run, its artifact list and each of the four artifacts',
    trace_viewing: 'npx playwright show-trace responsive-mobile-trace.zip (Playwright 1.58.2), or upload it to https://trace.playwright.dev',
  }, null, 2) + '\n');
});
