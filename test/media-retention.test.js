// Uploaded media is deleted after MEDIA_RETENTION_HOURS (default 48), once an hour.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarness } from './harness.js';

let h, dir;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), 'pt-media-'));
	h = await createHarness();
	const { createFsBucket } = await import('../src/platform/node/bucket.js');
	h.env.MEDIA_BUCKET = createFsBucket(dir);
});
afterEach(async () => {
	await h.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('media retention', () => {
	it('deletes uploads older than 48 hours, keeps newer ones, runs at most hourly', async () => {
		const b = h.env.MEDIA_BUCKET;
		const old = '00000000-0000-4000-8000-000000000001.jpg';
		const fresh = '00000000-0000-4000-8000-000000000002.jpg';
		await b.put(old, new Uint8Array([1]), { httpMetadata: { contentType: 'image/jpeg' } });
		await b.put(fresh, new Uint8Array([2]), { httpMetadata: { contentType: 'image/jpeg' } });
		const threeDaysAgo = (Date.now() - 72 * 3600 * 1000) / 1000;
		utimesSync(join(dir, old), threeDaysAgo, threeDaysAgo);
		const { purgeOldMedia } = await import('../src/lib/retention.js');
		expect(await purgeOldMedia(h.env)).toBe(1);
		expect(existsSync(join(dir, old))).toBe(false);
		expect(existsSync(join(dir, `${old}.meta.json`))).toBe(false);
		expect(existsSync(join(dir, fresh))).toBe(true);
		expect(await purgeOldMedia(h.env)).toBe(0); // not again within the hour
	});
});
