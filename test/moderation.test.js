import { describe, it, expect } from 'vitest';
import { isGenderNoise } from '../src/core/moderation.js';

describe('gender-question filter', () => {
	it('catches gender questions', () => {
		for (const t of ['f here?', 'girl here?', 'any girls here', 'boys here?', 'm', 'f?', 'm or f', 'asl', 'парень тут?']) expect(isGenderNoise(t), t).toBe(true);
	});
	it("doesn't flag ordinary sentences like \"I'm here\"", () => {
		for (const t of ["Hey everyone, I'm Melissa. I'm here to flirt and chat!", 'I’m here', 'im here', 'Im here to chat', 'mmm here we go'])
			expect(isGenderNoise(t), t).toBe(false);
	});
});
