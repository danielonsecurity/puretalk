// Files stored here reach Telegram as uploads where it doesn't take a URL (lib/telegram.js).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarness, BOT_TOKEN } from './harness.js';

let h, dir;
beforeEach(async () => {
	const { createFsBucket } = await import('../src/platform/node/bucket.js');
	dir = mkdtempSync(join(tmpdir(), 'pt-up-'));
	const bucket = createFsBucket(dir);
	await bucket.list(); // the folder is ready
	h = await createHarness({ MEDIA_BUCKET: bucket });
});
afterEach(async () => {
	await h.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('uploads to Telegram', () => {
	it('uploads a round video once, then reuses its file id; photos go by URL', async () => {
		const { storeMedia } = await import('../src/platform/storage.js');
		const { tg } = await import('../src/lib/telegram.js');
		const one = await h.telegramUser(7700001);
		const two = await h.telegramUser(7700002);
		const url = await storeMedia(h.env, `${crypto.randomUUID()}.mp4`, new Uint8Array(9));
		await Promise.all([one, two].map((u) => tg('sendVideoNote', { chat_id: u.id, video_note: url, reply_markup: { inline_keyboard: [] } }, BOT_TOKEN)));
		const sent = [one, two].map((u) => u.calls('sendVideoNote')[0].body.video_note);
		expect(sent.filter((v) => typeof v === 'object')).toEqual([{ name: 'video_note.mp4', size: 9 }]);
		expect(sent.filter((v) => /^up_/.test(v))).toHaveLength(1);

		const pic = await storeMedia(h.env, `${crypto.randomUUID()}.jpg`, new Uint8Array(3));
		await tg('sendPhoto', { chat_id: one.id, photo: pic }, BOT_TOKEN);
		expect(one.calls('sendPhoto')[0].body.photo).toBe(pic);
	});

	it('never downloads a URL that is not its own', async () => {
		const { tg } = await import('../src/lib/telegram.js');
		const u = await h.telegramUser(7700003);
		await tg('sendDocument', { chat_id: u.id, document: 'http://127.0.0.1:1/secret.pdf' }, BOT_TOKEN);
		expect(u.calls('sendDocument')[0].body.document).toBe('http://127.0.0.1:1/secret.pdf');
	});
});
