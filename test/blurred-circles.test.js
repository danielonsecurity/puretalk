// Round video messages ("circles") are blurred where other media is: Telegram can't blur a
// video note, so it gets a blurred video (fetched once, then reused); the web keeps the circle.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHarness } from './harness.js';

let h;
beforeEach(async () => {
	h = await createHarness();
});
afterEach(async () => {
	await h.close();
});

const adult = { age: '30', nsfwEnabled: true };
const circle = { video_note: { file_id: 'note_abc', file_unique_id: 'u_abc', length: 240, duration: 4 } };

describe('circles', () => {
	it('arrive blurred in an 18+ room: Telegram gets a blurred video, the web a blurred circle', async () => {
		const sam = await h.telegramUser(8101, { nickname: 'Sam', ...adult });
		const ann = await h.telegramUser(8102, { nickname: 'Ann', ...adult });
		const bea = await h.telegramUser(8103, { nickname: 'Bea', ...adult });
		const web = await h.webUser({ age: 30, profile: { nsfwEnabled: true } });
		for (const u of [sam, ann, bea]) await u.click('join_lobby_global_nsfw_den');
		await web.frame({ type: 'action', data: 'join_lobby_global_nsfw_den' });

		await sam.send(circle);

		const videos = [ann, bea].map((u) => h.telegram.to(u.tgId, 'sendVideo').at(-1)?.body);
		for (const v of videos) expect(v).toMatchObject({ has_spoiler: true });
		for (const u of [ann, bea]) expect(h.telegram.to(u.tgId, 'sendVideoNote')).toHaveLength(0);
		// One of them made Telegram fetch the circle from our media proxy; the other got that video.
		const byUrl = videos.filter((v) => /^https?:\/\/.*\/api\/media\/tg\/note_abc\?s=/.test(v.video));
		expect(byUrl).toHaveLength(1);
		expect(videos.find((v) => v !== byUrl[0]).video).toMatch(/^vid_/);
		expect(videos.every((v) => /Sam/.test(v.caption || ''))).toBe(true); // who sent it

		const onWeb = web.botMessages().find((m) => m.media?.kind === 'video_note');
		expect(onWeb?.media.spoiler).toBe(true);
	});

	it('stay circles where media is not blurred', async () => {
		const sam = await h.telegramUser(8201, { nickname: 'Sam' });
		const ann = await h.telegramUser(8202, { nickname: 'Ann' });
		for (const u of [sam, ann]) await u.click('join_lobby_global_sfw_lounge');
		await sam.send(circle);
		expect(h.telegram.to(ann.tgId, 'sendVideoNote').at(-1)?.body.video_note).toBe('note_abc');
		expect(h.telegram.to(ann.tgId, 'sendVideo')).toHaveLength(0);
	});
});
