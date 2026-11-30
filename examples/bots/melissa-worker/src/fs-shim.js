// A synchronous in-memory stand-in for the two node:fs calls Melissa uses.
// The Durable Object loads the files before starting her and persists writes.
const files = new Map();
let persist = null;

export function preload(entries, onWrite) {
	for (const [name, content] of entries) files.set(name, content);
	persist = onWrite;
}

export function readFileSync(name) {
	if (!files.has(name)) {
		const err = new Error(`ENOENT: ${name}`);
		err.code = 'ENOENT';
		throw err;
	}
	return files.get(name);
}

export function writeFileSync(name, content) {
	files.set(name, String(content));
	persist?.(name, String(content));
}

export default { readFileSync, writeFileSync };
