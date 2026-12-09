import { createAdminGateway, frontendBootstrap } from './gateway.js';

export const inject = ['webServer'];

/** One Host and one robot runtime, with a second loopback-only Web entrance. */
export function apply(ctx) {
  const port = Number(process.env.JINCHAN_ADMIN_PORT || 3083);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid JINCHAN_ADMIN_PORT');
  ctx.effect(() => ctx.webServer.tapIndex(html => html.replace(/<\/head>/i,
    `<script>${frontendBootstrap(port)}</script>\n</head>`)));
  ctx.effect(() => {
    const gateway = createAdminGateway({ port, upstream: () => ctx.webServer.getOrigin() });
    gateway.on('error', error => ctx.logger.error('Native admin entrance failed: %s', error.message));
    gateway.listen(port, '127.0.0.1');
    return () => gateway.shutdown();
  });
}
