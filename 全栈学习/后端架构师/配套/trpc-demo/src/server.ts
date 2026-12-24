import { createHTTPServer } from '@trpc/server/adapters/standalone';
import { appRouter, type Context } from './router.js';

const server = createHTTPServer({
  router: appRouter,
  basePath: '/trpc',
  createContext(): Context {
    return { requestId: `req_${Math.random().toString(36).slice(2, 10)}` };
  },
  onError({ error, path }) {
    console.error(`[tRPC error] ${path ?? '<no-path>'}: ${error.message}`);
  },
});

server.listen(3000, () => {
  console.log('tRPC server ready at http://localhost:3000/trpc');
});
