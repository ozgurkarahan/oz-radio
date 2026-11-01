import { devices, expect, test, type Locator, type Page } from '@playwright/test';
import { avatar, fulfillMedia, MEDIA, mockApi, mockVoice, type VoiceMock } from './support/mock-api';
import { mockDemoSocket, demoHooks } from './support/demo-ws-fixtures';
import { CaptionPacer } from '../demos/frontend/src/services/demoCaptions';

const LANGUAGES = ['en-US', 'fr-FR', 'es-ES', 'ar-SA'];
const PUBLIC = '/decks/deck-demo-en/present';

async function publicPage(page: Page) {
  await mockApi(page, 'visitor', { catalog: 'demo', demoSessionSeconds: 300 });
  await page.route('**/api/demo/config', (route) => route.fulfill({ json: {
    enabled: true, session_seconds: 300, languages: LANGUAGES,
    qa: { enabled: true, max_questions: 2, max_audio_seconds: 15 }, remaining_today: 20,
  } }));
}

/** Space between the text and each content edge of its box: 0 on the side the text starts from. */
const edgeGaps = (locator: Locator) => locator.evaluate((el) => {
  const style = getComputedStyle(el);
  const box = el.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(el);
  const text = range.getBoundingClientRect();
  return {
    left: Math.round(text.left - box.left - parseFloat(style.borderLeftWidth) - parseFloat(style.paddingLeft)),
    right: Math.round(box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight) - text.right),
  };
});

async function admin(page: Page): Promise<VoiceMock> {
  await mockApi(page, 'admin');
  const voice = await mockVoice(page);
  await page.goto('/decks/deck-plain/present');
  await page.waitForLoadState('networkidle');
  await page.getByRole('button', { name: 'Connect avatar' }).click();
  await avatar.connected(page);
  return voice;
}

test('cancelled caption fragments and starts cannot resurrect a discarded turn', () => {
  let now = 0;
  const pacer = new CaptionPacer({ now: () => now });
  pacer.cancel('late');
  pacer.caption({ response_id: 'late', slide: 0, kind: 'narration', text: 'Old words', final: true });
  pacer.start('late');
  pacer.word({ response_id: 'late', text: 'Old', audio_offset_ms: 0 });
  now = 10_000;
  pacer.tick();
  expect(pacer.view).toBeNull();
  pacer.caption({ response_id: 'new', slide: 1, kind: 'narration', text: 'New words', final: true });
  pacer.start('new');
  pacer.end('new');
  expect(pacer.view).toMatchObject({ responseId: 'new', text: 'New words', slide: 1 });
});

test('active slide navigation cancels and clears old audio, coalesces clicks, and rejects stale responses', async ({ page }) => {
  const voice = await admin(page);
  await page.getByRole('button', { name: 'Present all' }).click();
  await expect.poll(() => voice.items.length).toBe(1);
  const firstRequest = voice.ofType('response.create')[0].response.metadata.narration_request_id;
  await avatar.startTurn(page, voice.items[0]);
  await page.getByTestId('slide-next').click();
  await page.getByTestId('slide-next').click();
  await expect(page.getByTestId('slide-counter')).toContainText('Slide 3 of 3');
  await expect.poll(() => voice.ofType('output_audio_buffer.clear').length).toBeGreaterThan(0);
  await page.evaluate(() => (window as any).__ozRadioTest.audioLevel(-90));
  await expect.poll(() => voice.items.length).toBe(2);
  expect(voice.ofType('conversation.item.create').map((m) => m.item.content[0].text)).toEqual([
    expect.stringContaining('Notes 1'), expect.stringContaining('Notes 3'),
  ]);
  voice.send({ type: 'response.created', response: { id: 'late', metadata: { narration_request_id: firstRequest } } });
  voice.send({ type: 'response.audio_transcript.done', response_id: 'late', transcript: 'STALE WORDS' });
  voice.send({ type: 'response.done', response: { id: 'late', status: 'completed' } });
  await avatar.finishTurn(page, voice.items[0]);
  await page.waitForTimeout(1000);
  await expect(page.getByTestId('slide-counter')).toContainText('Slide 3 of 3');
  expect(voice.items).toHaveLength(2);
  await expect(page.getByTestId('live-captions-text')).not.toContainText('STALE WORDS');
});

test('one-slide mode stays one-slide and disconnected browsing stays silent', async ({ page }) => {
  const voice = await admin(page);
  await page.getByRole('button', { name: 'Speak slide 1' }).click();
  await expect.poll(() => voice.items.length).toBe(1);
  await page.getByTestId('slide-next').click();
  await expect.poll(() => voice.items.length).toBe(2);
  await avatar.finishTurn(page, voice.items[1]);
  await page.waitForTimeout(1300);
  await expect(page.getByTestId('slide-counter')).toContainText('Slide 2 of 3');
  expect(voice.items).toHaveLength(2);
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await page.getByTestId('slide-next').click();
  await page.waitForTimeout(800);
  expect(voice.items).toHaveLength(2);
});

test('Stop cancels a pending slide restart', async ({ page }) => {
  const voice = await admin(page);
  await page.getByRole('button', { name: 'Present all' }).click();
  await expect.poll(() => voice.items.length).toBe(1);
  await page.getByTestId('slide-next').click();
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await page.waitForTimeout(1300);
  expect(voice.items).toHaveLength(1);
});

test('paused browsing stays silent and a language reconnect retains pause', async ({ page }) => {
  const voice = await admin(page);
  await page.getByRole('button', { name: 'Present all' }).click();
  await expect.poll(() => voice.items.length).toBe(1);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByTestId('slide-next').click();
  await page.waitForTimeout(1000);
  expect(voice.items).toHaveLength(1);
  await page.getByLabel('Language').selectOption('fr-FR');
  await expect.poll(() => voice.ofType('session.update').length).toBe(2);
  await avatar.connected(page);
  await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
  await page.waitForTimeout(1000);
  expect(voice.items).toHaveLength(1);
});

test('Stop while translating prevents a delayed language reconnect', async ({ page }) => {
  const voice = await admin(page);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/decks/deck-plain/translate-notes', async (route) => {
    await wait;
    await route.fulfill({ json: { deck_id: 'deck-plain', target_language: 'fr-FR',
      translated_notes: { 0: 'Bonjour', 1: 'Deux', 2: 'Trois' }, cached: false } });
  });
  await page.getByLabel('Language').selectOption('fr-FR');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  release();
  await expect(page.getByRole('button', { name: 'Connect avatar' })).toBeEnabled();
  await page.waitForTimeout(1000);
  expect(voice.ofType('session.update')).toHaveLength(1);
  expect(voice.items).toHaveLength(0);
});

test('Arabic chooses a native voice, waits for translation, and exposes RTL captions', async ({ page }) => {
  await mockApi(page, 'admin');
  const voice = await mockVoice(page);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/decks/deck-plain/translate-notes', async (route) => {
    await wait;
    await route.fulfill({ json: { deck_id: 'deck-plain', target_language: 'ar-SA',
      translated_notes: { 0: 'مرحبا بكم', 1: 'الشريحة الثانية', 2: 'الشريحة الثالثة' }, cached: false } });
  });
  await page.goto('/decks/deck-plain/present');
  await page.getByLabel('Language').selectOption('ar-SA');
  await expect(page.getByLabel('Voice')).toHaveValue('ar-SA-ZariyahNeural');
  await expect(page.getByRole('button', { name: 'Connect avatar' })).toBeDisabled();
  expect(voice.url).toBeNull();
  release();
  await page.getByRole('button', { name: 'Connect avatar' }).click();
  await avatar.connected(page);
  await page.getByRole('button', { name: 'Speak slide 1' }).click();
  await expect.poll(() => voice.items.length).toBe(1);
  expect(voice.ofType('session.update')[0].session).toMatchObject({ language: 'ar-SA', voice: 'ar-SA-ZariyahNeural' });
  expect(voice.ofType('conversation.item.create')[0].item.content[0].text).toContain('مرحبا بكم');
  voice.send({ type: 'response.audio_transcript.done', response_id: 'resp_1', transcript: 'مرحبا بكم' });
  await avatar.finishTurn(page, voice.items[0]);
  const caption = page.getByTestId('live-captions-text');
  await expect(caption).toHaveText('مرحبا بكم');
  await expect(caption).toHaveAttribute('dir', 'auto');
  await expect(page.getByTestId('live-captions')).toHaveAttribute('lang', 'ar');
  await expect(page.getByLabel('Language').locator('option[value=kmr]')).toBeDisabled();
  const notes = page.getByTestId('slide-notes-text');
  await expect(notes).toHaveText('مرحبا بكم');
  await expect(notes).toHaveAttribute('dir', 'auto');
  const gaps = await edgeGaps(notes);
  expect(gaps.right, 'Arabic notes start at the right edge').toBeLessThanOrEqual(1);
  expect(gaps.left).toBeGreaterThan(40);
});

test('rapid language changes reconnect only the latest language and keep presentation mode', async ({ page }) => {
  const voice = await admin(page);
  await page.getByRole('button', { name: 'Present all' }).click();
  await expect.poll(() => voice.items.length).toBe(1);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/decks/deck-plain/translate-notes', async (route) => {
    const language = route.request().postDataJSON().target_language;
    if (language === 'fr-FR') await wait;
    await route.fulfill({ json: { target_language: language,
      translated_notes: { 0: language, 1: language, 2: language }, cached: false } });
  });
  await page.getByLabel('Language').selectOption('fr-FR');
  await page.getByLabel('Language').selectOption('ar-SA');
  await expect.poll(() => voice.ofType('session.update').length).toBe(2);
  await avatar.connected(page);
  release();
  await expect.poll(() => voice.items.length).toBe(2);
  expect(voice.ofType('session.update')[1].session.language).toBe('ar-SA');
  expect(voice.ofType('conversation.item.create')[1].item.content[0].text).toContain('ar-SA');
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
});

test('leaving an embedded video narrates the selected slide without a late video advance', async ({ page }) => {
  await mockApi(page, 'admin');
  const voice = await mockVoice(page);
  await page.route('**/media/embedded.mp4', (route) => fulfillMedia(route, MEDIA.mp4));
  await page.route('**/api/decks/deck-plain', (route) => route.fulfill({ json: {
    deck_id: 'deck-plain', title: 'Video deck', filename: 'video.pptx', language: 'en-US', slide_count: 3,
    slides: [
      { index: 0, title: 'Video', body: '', notes: '', video_url: '/media/embedded.mp4' },
      { index: 1, title: 'Selected', body: '', notes: 'Selected notes' },
      { index: 2, title: 'Last', body: '', notes: 'Do not skip here' },
    ],
  } }));
  await page.goto('/decks/deck-plain/present');
  await page.getByRole('button', { name: 'Connect avatar' }).click();
  await avatar.connected(page);
  await page.getByRole('button', { name: 'Present all' }).click();
  const video = page.locator('.slide-viewer video');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);
  const oldVideo = await video.elementHandle();
  await page.getByTestId('slide-next').click();
  await expect.poll(() => voice.items.length).toBe(1);
  await oldVideo!.evaluate((v) => v.dispatchEvent(new Event('ended')));
  await page.waitForTimeout(1000);
  await expect(page.getByTestId('slide-counter')).toHaveText('Slide 2 of 3');
  expect(voice.ofType('conversation.item.create')[0].item.content[0].text).toContain('Selected notes');
  expect(voice.items).toHaveLength(1);
});

test('direct Live loading prepares the chosen language, discards stale Q&A, and reserves the phone dock', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, 'admin');
  const voice = await mockVoice(page);
  await page.route('**/api/presentations', (r) => r.fulfill({ json: [{ id: 'pres-9', filename: 'demo.pptx', slide_count: 2 }] }));
  await page.route('**/api/slides/pres-9', (r) => r.fulfill({ json: {
    id: 'pres-9', filename: 'demo.pptx', language: 'en-US', slide_count: 2,
    slides: [0, 1].map((index) => ({ index, title: `Slide ${index + 1}`, body: '', notes: `Notes ${index + 1}` })),
  } }));
  await page.route('**/api/presentations/pres-9/translate-notes', (r) => r.fulfill({ json: {
    presentation_id: 'pres-9', target_language: 'ar-SA', cached: false,
    translated_slides: [{ index: 0, translated_notes: 'مرحبا بكم' }, { index: 1, translated_notes: 'الشريحة الثانية' }],
  } }));
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const questions: unknown[] = [];
  await page.route('**/api/agent/chat', async (r) => {
    questions.push(r.request().postDataJSON());
    const first = questions.length === 1;
    if (first) await wait;
    await r.fulfill({ json: { reply: first ? 'STALE REPLY' : 'الإجابة العربية' } });
  });
  await page.goto('/live');
  await page.locator('.deck-picker__open').first().click();
  await page.getByTestId('qa-input').fill('First question');
  await page.getByRole('button', { name: 'Send question' }).click();
  await expect.poll(() => questions.length).toBe(1);
  await page.getByLabel('Language').selectOption('ar-SA');
  release();
  await expect(page.getByRole('button', { name: 'Connect avatar' })).toBeEnabled();
  await page.getByTestId('qa-input').fill('ما هذا؟');
  await page.getByRole('button', { name: 'Send question' }).click();
  await expect(page.locator('.qa-chat__messages')).toContainText('الإجابة العربية');
  await expect(page.locator('.qa-chat__messages')).not.toContainText('STALE');
  expect(questions[1]).toMatchObject({ language: 'ar-SA', presentation_id: 'pres-9', slide_index: 0 });
  await page.getByRole('button', { name: 'Connect avatar' }).click();
  await avatar.connected(page);
  const stop = page.getByRole('button', { name: 'Disconnect', exact: true });
  await expect(stop).toBeInViewport({ ratio: 1 });
  const geometry = await page.evaluate(() => ({
    padding: parseFloat(getComputedStyle(document.querySelector('.page.live-page')!).paddingBottom),
    dock: document.querySelector('.avatar-dock')!.getBoundingClientRect().height,
  }));
  expect(geometry.padding).toBeGreaterThan(geometry.dock);
});

test('chat bubbles follow their own text direction, whatever the first message was', async ({ page }) => {
  await mockApi(page, 'admin');
  await page.route('**/api/presentations', (r) => r.fulfill({ json: [{ id: 'pres-9', filename: 'demo.pptx', slide_count: 2 }] }));
  await page.route('**/api/slides/pres-9', (r) => r.fulfill({ json: {
    id: 'pres-9', filename: 'demo.pptx', language: 'en-US', slide_count: 2,
    slides: [0, 1].map((index) => ({ index, title: `Slide ${index + 1}`, body: '', notes: `Notes ${index + 1}` })),
  } }));
  await page.route('**/api/agent/chat', (r) => r.fulfill({ json: { reply: 'الإجابة العربية' } }));
  await page.goto('/live');
  await page.locator('.deck-picker__open').first().click();
  await page.getByTestId('qa-input').fill('What is this?');
  await page.getByRole('button', { name: 'Send question' }).click();
  const user = page.locator('.qa-chat__msg--user [dir="auto"]');
  const reply = page.locator('.qa-chat__msg--assistant [dir="auto"]', { hasText: 'الإجابة العربية' });
  await expect(reply).toBeVisible();
  await expect(user).toHaveCSS('direction', 'ltr');
  await expect(reply).toHaveCSS('direction', 'rtl');
  await expect(reply).toHaveCSS('text-align', 'start');
});

test('public language is fixed until Stop; dropdown selection alone does not translate', async ({ page }) => {
  await publicPage(page);
  const requests: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST') requests.push(r.url()); });
  const voice = await mockVoice(page);
  await page.goto(PUBLIC);
  await page.waitForLoadState('networkidle');
  const language = page.getByLabel('Language', { exact: true });
  await expect(language.locator('option:not([disabled])')).toHaveCount(4);
  for (const locale of LANGUAGES) {
    await language.selectOption(locale);
    const oldMessages = voice.sent.length;
    expect(requests.filter((r) => r.includes('translate'))).toEqual([]);
    await page.getByTestId('demo-start').click();
    await expect(language).toBeDisabled();
    await expect.poll(() => voice.url).toContain(`language=${locale}`);
    await avatar.connected(page);
    await expect.poll(() => voice.sent.slice(oldMessages).filter((m) => m.type === 'demo.speak').length).toBe(1);
    await expect(page.getByTestId('slide-counter')).toContainText('Slide 1 of 5');
    await page.getByTestId('demo-stop').click();
    await expect(language).toBeEnabled();
  }
  expect(requests.filter((r) => r.includes('translate'))).toEqual([]);
});

test('public preparation survives the ICE setup timeout and Stop prevents delayed startup', async ({ page }) => {
  await page.clock.install();
  await publicPage(page);
  let send: ((message: object) => void) | undefined;
  let closed = false;
  await page.routeWebSocket(/\/ws\/voice\/demo/, (ws) => {
    send = (message) => ws.send(JSON.stringify(message));
    ws.onClose(() => { closed = true; });
    send({ type: 'demo.preparing', language: 'fr-FR', remaining_ms: 300_000 });
  });
  await page.goto(PUBLIC);
  await page.getByLabel('Language', { exact: true }).selectOption('fr-FR');
  await page.getByTestId('demo-start').click();
  await expect(page.getByTestId('demo-status')).toContainText('Preparing Français narration');
  await page.clock.fastForward(20_000);
  await expect(page.getByTestId('demo-stop')).toBeEnabled();
  await expect(page.getByLabel('Language', { exact: true })).toBeDisabled();
  await page.getByTestId('demo-stop').click();
  await expect.poll(() => closed).toBe(true);
  await expect(page.getByLabel('Language', { exact: true })).toBeEnabled();
  await expect(page.getByTestId('demo-start')).toBeVisible();
});

const READING_SIDE = [
  { name: 'Arabic', language: 'ar-SA', narration: 'مرحبا بكم', question: 'ما هذا؟', answer: 'الإجابة العربية', side: 'right' },
  { name: 'English', language: 'en-US', narration: 'Hello there.', question: 'What is this?', answer: 'The English answer.', side: 'left' },
] as const;

for (const c of READING_SIDE) {
  test(`${c.name} captions, question and answer start on the ${c.side} edge`, async ({ page }) => {
    await publicPage(page);
    const mock = await mockDemoSocket(page, { slideCount: 5, language: c.language, idleCloseMs: false, wordMs: 10,
      narrations: Array.from({ length: 5 }, () => c.narration), answer: c.answer, transcript: c.question });
    await page.goto(PUBLIC);
    await page.getByLabel('Language', { exact: true }).selectOption(c.language);
    await page.getByTestId('demo-start').click();
    await demoHooks.connected(page);
    await expect.poll(() => mock.items.length).toBe(1);
    const [start, end] = c.side === 'right' ? (['right', 'left'] as const) : (['left', 'right'] as const);
    const startsAtEdge = (name: string, gaps: { left: number; right: number }) => {
      expect(gaps[start], `${name} starts at the ${start} edge: ${JSON.stringify(gaps)}`).toBeLessThanOrEqual(1);
      expect(gaps[end], `${name} leaves the ${end} side free: ${JSON.stringify(gaps)}`).toBeGreaterThan(40);
    };
    await demoHooks.startTurn(page, mock.items[0]);
    const caption = page.getByTestId('live-captions-text');
    await expect(caption).toHaveText(c.narration);
    startsAtEdge('caption', await edgeGaps(caption));
    await page.getByTestId('qa-text-input').fill(c.question);
    await page.getByTestId('qa-text-submit').click();
    await demoHooks.finishTurn(page, mock.items[0]);
    const answer = page.locator('[data-testid="qa-answer"] p');
    await expect(answer).toHaveText(c.answer);
    startsAtEdge('question', await edgeGaps(page.locator('[data-testid="qa-transcript"] > [dir="auto"]')));
    startsAtEdge('answer', await edgeGaps(answer));
  });
}

for (const phone of [false, true]) {
  test.describe(phone ? 'Phone presenter geometry' : 'Desktop presenter geometry', () => {
    if (phone) {
      const { defaultBrowserType: _, ...device } = devices['Pixel 7'];
      test.use(device);
    } else test.use({ viewport: { width: 1280, height: 720 } });
    test('Stop stays in the same location with long captions, Q&A and scrolling', async ({ page }, testInfo) => {
      await publicPage(page);
      const voice = await mockDemoSocket(page, { slideCount: 5, idleCloseMs: false, wordMs: 10,
        narrations: Array.from({ length: 5 }, () => 'A long narration. '.repeat(80)) });
      await page.goto(PUBLIC);
      await page.waitForLoadState('networkidle');
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      const start = page.getByTestId('demo-start');
      await start.scrollIntoViewIfNeeded();
      const before = await start.boundingBox();
      await start.click();
      const stop = page.getByTestId('demo-stop');
      const duringConnect = await stop.boundingBox();
      await demoHooks.connected(page);
      await expect.poll(() => voice.items.length).toBe(1);
      await demoHooks.startTurn(page, voice.items[0]);
      const connected = await stop.boundingBox();
      await page.waitForTimeout(1300);
      await expect(page.getByTestId('live-captions-text')).toContainText('A long narration.');
      const speaking = await stop.boundingBox();
      for (const box of [duringConnect, connected, speaking]) {
        expect(box).not.toBeNull();
        expect(Math.abs(box!.y - before!.y), JSON.stringify({ before, duringConnect, connected, speaking })).toBeLessThanOrEqual(2);
      }
      await page.getByTestId('qa-text-input').fill('What is this presentation about?');
      await expect(stop).toBeInViewport({ ratio: 1 });
      await page.locator('.avatar-dock__content').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await expect(stop).toBeInViewport({ ratio: 1 });
      expect(await stop.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      })).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('stable-presenter-controls.png') });
    });
  });
}
