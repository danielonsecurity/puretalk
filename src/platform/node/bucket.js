// src/platform/node/bucket.js
//
// The small part of the R2 bucket API PureTalk uses (put/get/head/list/delete),
// backed by a folder. Content types are kept in a sidecar file next to each object.

import { mkdir, readFile, writeFile, stat, readdir, unlink } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { join, resolve, basename } from 'node:path';

export function createFsBucket(dir) {
	const root = resolve(dir);
	const ready = mkdir(root, { recursive: true });
	// Keys are generated server-side (uuid.ext); basename() is a second guard against traversal.
	const pathFor = (key) => join(root, basename(String(key)));

	return {
		root,
		async put(key, body, opts = {}) {
			await ready;
			const bytes = body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer());
			await writeFile(pathFor(key), bytes, { flag: 'wx' });
			await writeFile(`${pathFor(key)}.meta.json`, JSON.stringify({ contentType: opts.httpMetadata?.contentType || null }));
			return { key, size: bytes.byteLength };
		},
		async head(key) {
			try {
				const s = await stat(pathFor(key));
				return { key, size: s.size };
			} catch {
				return null;
			}
		},
		async get(key) {
			const head = await this.head(key);
			if (!head) return null;
			let contentType = null;
			try {
				contentType = JSON.parse(await readFile(`${pathFor(key)}.meta.json`, 'utf8')).contentType;
			} catch {}
			return { key, size: head.size, httpMetadata: { contentType }, body: Readable.toWeb(createReadStream(pathFor(key))) };
		},
		/** Like R2: { objects: [{ key, size, uploaded }], truncated } (all at once: media folders stay small). */
		async list() {
			await ready;
			const objects = [];
			for (const name of await readdir(root)) {
				if (name.endsWith('.meta.json')) continue;
				const s = await stat(join(root, name)).catch(() => null);
				if (s?.isFile()) objects.push({ key: name, size: s.size, uploaded: s.mtime });
			}
			return { objects, truncated: false };
		},
		async delete(keys) {
			for (const key of Array.isArray(keys) ? keys : [keys]) {
				await unlink(pathFor(key)).catch(() => {});
				await unlink(`${pathFor(key)}.meta.json`).catch(() => {});
			}
		},
	};
}
