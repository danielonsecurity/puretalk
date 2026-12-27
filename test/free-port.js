import net from 'node:net';

/** A port nothing listens on, from the system. */
export const freePort = () =>
	new Promise((resolve, reject) => {
		const s = net.createServer();
		s.once('error', reject);
		s.listen(0, '127.0.0.1', () => {
			const { port } = s.address();
			s.close(() => resolve(port));
		});
	});
