// src/handlers/api/gifs.js
//
// GIF search for the web app's picker, through this server: the Giphy key is a
// server setting (GIPHY_API_KEY, or the setup wizard), so it isn't in the page's
// JavaScript and changing it needs no rebuild.
//
//   GET /api/gifs?q=<search>&nsfw=1   -> { gifs: [{ id, url, preview, width, height }] } | 404 { error: 'not_configured' }

import { instanceSettings, nsfwAllowed } from '../../config/instance.js';

export async function handleGifs(request, env) {
	const key = env.GIPHY_API_KEY || instanceSettings().giphyKey;
	if (!key) return Response.json({ error: 'not_configured', message: 'GIFs aren’t set up on this server yet (admin: Setup → Content → GIFs).' }, { status: 404 });
	const url = new URL(request.url);
	const q = (url.searchParams.get('q') || '').trim().slice(0, 50);
	// G everywhere; R only when asked for (18+ rooms) and the server allows 18+.
	const rating = url.searchParams.get('nsfw') === '1' && nsfwAllowed() ? 'r' : 'g';
	const endpoint = q
		? `https://api.giphy.com/v1/gifs/search?api_key=${encodeURIComponent(key)}&q=${encodeURIComponent(q)}&limit=18&rating=${rating}`
		: `https://api.giphy.com/v1/gifs/trending?api_key=${encodeURIComponent(key)}&limit=18&rating=${rating}`;
	const res = await fetch(endpoint).catch(() => null);
	if (!res?.ok) return Response.json({ error: 'giphy_unavailable', message: 'Giphy didn’t answer. Try again in a moment.' }, { status: 502 });
	const data = await res.json().catch(() => ({ data: [] }));
	const gifs = (data.data || [])
		.map((g) => ({
			id: g.id,
			url: g.images?.fixed_width_downsampled?.url || g.images?.downsized?.url || g.images?.original?.url, // what's sent: small and fast
			preview: g.images?.fixed_width?.url || g.images?.fixed_width_small?.url || g.images?.original?.url,
			width: Number(g.images?.fixed_width?.width) || null,
			height: Number(g.images?.fixed_width?.height) || null,
			title: g.title || '',
		}))
		.filter((g) => g.url);
	return Response.json({ gifs }, { headers: { 'Cache-Control': 'private, max-age=60' } });
}
