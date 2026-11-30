// src/lib/utils.js
import { t } from '../config/locales.js';

/**
 * Calculates human-readable account age
 */
export function getAccountAge(timestamp, lang) {
	if (!timestamp) return t(lang, 'day_today');

	const days = Math.floor((Date.now() - timestamp) / (1000 * 60 * 60 * 24));

	if (days === 0) return t(lang, 'day_today');
	if (days === 1) return t(lang, 'day_singular', { n: 1 }); // 🎯 FIXED: Singular Day
	if (days < 30) return t(lang, 'day_plural', { n: days });

	const months = Math.floor(days / 30);
	if (months === 1) return t(lang, 'month_singular', { n: 1 }); // 🎯 FIXED: Singular Month
	return t(lang, 'month_plural', { n: months });
}

/**
 * Helper to prevent HTML injection (You can move your 'esc' helper here too!)
 */
export function esc(str) {
	if (!str) return '';
	return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Slices a string while respecting multi-byte characters (emojis)
 */
export function safeSlice(str, length) {
	if (!str) return '';
	return Array.from(str).slice(0, length).join('');
}

/**
 * Removes null bytes and fix broken surrogate pairs
 */
export function sanitize(str) {
	if (typeof str !== 'string') return '';
	// Remove null bytes and other common illegal control characters
	// but keep newlines and tabs
	return str
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, '')
		.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '') // lonely high-surrogate
		.replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, ''); // lonely low-surrogate
}

export function chunkArray(array, size) {
	const chunks = [];
	for (let i = 0; i < array.length; i += size) {
		chunks.push(array.slice(i, i + size));
	}
	return chunks;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Converts a 2-letter ISO country code into its corresponding Telegram flag emoji.
 * @param {string} countryCode e.g., 'DE', 'US', 'BR'
 * @returns {string} e.g., '🇩🇪', '🇺🇸', '🇧🇷'
 */
export function getCountryEmoji(countryCode) {
	if (!countryCode || countryCode.length !== 2) return '';
	return String.fromCodePoint(...[...countryCode.toUpperCase()].map((char) => 127397 + char.charCodeAt(0)));
}
