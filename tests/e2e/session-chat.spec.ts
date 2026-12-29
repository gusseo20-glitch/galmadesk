// Chat over the control channel between two real instances: the viewer's side panel and the host's
// indicator, in both directions.
import { test, expect } from './fixtures.ts';
import { expectSessionAlive, startSessionPair } from './helpers/index.ts';

test('chat: both ways between the viewer panel and the host indicator', async ({ stage }, testInfo) => {
  test.setTimeout(180_000);
  const pair = await startSessionPair(stage, testInfo);
  const { viewerPage, indicator } = pair;

  // B writes first
  await viewerPage.getByTestId('viewer-tb-chat').click();
  await expect(viewerPage.getByTestId('viewer-chat')).toBeVisible();
  await viewerPage.getByTestId('viewer-chat-input').fill('Hola, ¿me ves? ñ 😀');
  await viewerPage.getByTestId('viewer-chat-send').click();
  await expect(viewerPage.getByTestId('viewer-chat-log')).toContainText('Hola, ¿me ves? ñ 😀');
  await expect(viewerPage.getByTestId('viewer-chat-input')).toHaveValue('');

  // on A the indicator opens the conversation by itself: the host user must see what the viewer writes
  await expect(indicator.getByTestId('indicator')).toHaveAttribute('data-layout', 'chat', { timeout: 10_000 });
  await expect(indicator.getByTestId('chat'), pair.dump()).toContainText('Hola, ¿me ves? ñ 😀', { timeout: 10_000 });

  // A answers
  await indicator.getByTestId('chat-input').fill('Sí, te veo. Ya puedes empezar.');
  await indicator.getByTestId('chat-send').click();
  await expect(indicator.getByTestId('chat')).toContainText('Sí, te veo. Ya puedes empezar.');
  await expect(viewerPage.getByTestId('viewer-chat-log'), pair.dump()).toContainText('Sí, te veo. Ya puedes empezar.', { timeout: 10_000 });

  // several lines keep their order and arrive exactly once
  for (const line of ['uno', 'dos', 'tres']) {
    await viewerPage.getByTestId('viewer-chat-input').fill(line);
    await viewerPage.getByTestId('viewer-chat-input').press('Enter');
  }
  await expect(indicator.getByTestId('chat')).toContainText('tres', { timeout: 10_000 });
  const hostText = await indicator.getByTestId('chat').innerText();
  expect(hostText.indexOf('uno')).toBeLessThan(hostText.indexOf('dos'));
  expect(hostText.indexOf('dos')).toBeLessThan(hostText.indexOf('tres'));
  expect(hostText.split('tres').length - 1).toBe(1);

  // with the panel closed, a new line from A raises the unread badge on B's toolbar
  await viewerPage.getByTestId('viewer-tb-chat').click();
  await expect(viewerPage.getByTestId('viewer-chat')).toHaveCount(0);
  await indicator.getByTestId('chat-input').fill('¿Sigues ahí?');
  await indicator.getByTestId('chat-send').click();
  await expect(viewerPage.getByTestId('viewer-tb-chat')).toHaveAttribute('aria-label', 'Chat, 1 mensaje nuevo', { timeout: 10_000 });
  await viewerPage.getByTestId('viewer-tb-chat').click();
  await expect(viewerPage.getByTestId('viewer-chat-log')).toContainText('¿Sigues ahí?');

  await expectSessionAlive(pair);
});
