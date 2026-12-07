import { pathToFileURL } from 'node:url';
import { sendJson, startLightweightService, type RunningService } from './shared/createServiceServer.js';

export function startUserService(port = 4001): Promise<RunningService> {
  const users = new Map([
    ['101', { id: '101', name: 'Alice', email: 'alice@example.com' }],
    ['102', { id: '102', name: 'Bob', email: 'bob@example.com' }],
  ]);

  return startLightweightService({
    name: 'user-service',
    port,
    routes: [
      { method: 'GET', pattern: '/users', handler: ({ headers, res }) => sendJson(res, 200, { service: 'user-service', users: [...users.values()], receivedHeaders: headers }) },
      {
        method: 'GET',
        pattern: /^\/users\/([^/]+)$/,
        handler: ({ pathname, headers, res }) => {
          const user = users.get(pathname.split('/')[2] ?? '');
          if (!user) return sendJson(res, 404, { service: 'user-service', error: 'USER_NOT_FOUND' });
          sendJson(res, 200, { service: 'user-service', user, receivedHeaders: headers });
        },
      },
      {
        method: 'POST',
        pattern: '/users',
        handler: async ({ readJson, headers, res }) => {
          const body = await readJson<{ id?: string; name?: string; email?: string }>();
          const id = body.id ?? String(users.size + 101);
          const user = { id, name: body.name ?? 'Unnamed', email: body.email ?? `user${id}@example.com` };
          users.set(id, user);
          sendJson(res, 201, { service: 'user-service', user, receivedHeaders: headers });
        },
      },
      {
        method: 'PUT',
        pattern: /^\/users\/([^/]+)$/,
        handler: async ({ pathname, readJson, res }) => {
          const id = pathname.split('/')[2] ?? '';
          const body = await readJson<{ name?: string; email?: string }>();
          const user = { id, name: body.name ?? 'Updated', email: body.email ?? `user${id}@example.com` };
          users.set(id, user);
          sendJson(res, 200, { service: 'user-service', user });
        },
      },
      {
        method: 'PATCH',
        pattern: /^\/users\/([^/]+)$/,
        handler: async ({ pathname, readJson, res }) => {
          const id = pathname.split('/')[2] ?? '';
          const existing = users.get(id);
          if (!existing) return sendJson(res, 404, { service: 'user-service', error: 'USER_NOT_FOUND' });
          const merged = { ...existing, ...(await readJson<Partial<{ name: string; email: string }>>()), id };
          users.set(id, merged);
          sendJson(res, 200, { service: 'user-service', user: merged });
        },
      },
      {
        method: 'DELETE',
        pattern: /^\/users\/([^/]+)$/,
        handler: ({ pathname, res }) => {
          users.delete(pathname.split('/')[2] ?? '');
          res.writeHead(204).end();
        },
      },
    ],
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  startUserService(Number(process.env.PORT ?? 4001)).then((s) => console.log(`${s.name} at ${s.baseUrl}`));
}
