/**
 * Optional Fastify entry — run after `npm install`: npm run start:fastify
 */
import Fastify from 'fastify';
import { registerAnalyzeRoutes } from './routes/analyze.js';
import { MAX_BODY_BYTES, corsHeaders } from './httpPolicy.js';

const PORT = Number(process.env.PORT) || 3000;
// Fastify's 1 MB default body limit would reject the extension's image uploads.
const fastify = Fastify({ logger: true, bodyLimit: MAX_BODY_BYTES });

fastify.addHook('onRequest', async (request, reply) => {
  reply.headers(corsHeaders(request.headers.origin));
});

fastify.options('*', async (_request, reply) => reply.code(204).send());

fastify.get('/v1/health', async () => ({
  ok: true,
  service: 'ecohealth-backend',
  version: '1.0.0',
}));

await registerAnalyzeRoutes(fastify);
await fastify.listen({ port: PORT, host: '0.0.0.0' });
