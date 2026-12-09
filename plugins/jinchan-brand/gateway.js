import { createServer, request } from 'node:http';

export function frontendBootstrap(adminPort) {
  return `(()=>{const adminPort=${JSON.stringify(String(adminPort))};
    window.__JINCHAN_FRONTEND__=location.port===adminPort?'admin':'user';
    window.__JINCHAN_ADMIN_ORIGIN__='http://127.0.0.1:'+adminPort;
    if(window.__JINCHAN_FRONTEND__==='user'){
      document.title='金蝉AI平台';
      document.querySelectorAll('link[rel="icon"]').forEach(e=>e.remove());
      const icon=document.createElement('link');icon.rel='icon';icon.type='image/svg+xml';
      icon.href='data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg"/%3E';
      document.head.appendChild(icon);
    }
  })();`;
}

/** Local owner UI split, not an employee authorization boundary.
 * Credentials are never injected: the upstream validates its token/cookie.
 */
export function createAdminGateway({ port, upstream }) {
  const sockets = new Set();
  function target(req) {
    const listeningPort = server.address()?.port ?? port;
    const hosts = [`127.0.0.1:${listeningPort}`, `localhost:${listeningPort}`];
    if (!hosts.includes(req.headers.host)) throw new Error('Invalid Host');
    if (req.headers.origin && !hosts.some(host => req.headers.origin === `http://${host}`)) throw new Error('Invalid Origin');
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new Error('Cross-site request');
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new Error('Invalid request target');
    const url = new URL(upstream());
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || url.port === String(listeningPort)) {
      throw new Error('Admin entrance requires a separate loopback HTTP upstream');
    }
    const headers = { ...req.headers, host: url.host };
    if (headers.origin) headers.origin = url.origin;
    delete headers.forwarded;
    for (const name of Object.keys(headers)) if (name.startsWith('x-forwarded-')) delete headers[name];
    return { hostname: url.hostname, port: url.port, path: req.url, method: req.method, headers };
  }
  const server = createServer((req, res) => {
    let options;
    try { options = target(req); } catch { res.writeHead(403); res.end('Forbidden'); return; }
    const outbound = request(options, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    outbound.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('Backend unavailable'); });
    req.on('aborted', () => outbound.destroy());
    res.on('close', () => outbound.destroy());
    req.pipe(outbound);
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('upgrade', (req, socket, head) => {
    let options;
    try { options = target(req); } catch { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    const outbound = request(options);
    outbound.on('upgrade', (response, remote, remoteHead) => {
      const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage}`];
      for (let i = 0; i < response.rawHeaders.length; i += 2) lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) remote.write(head);
      if (remoteHead.length) socket.write(remoteHead);
      remote.on('error', () => socket.destroy());
      socket.on('error', () => remote.destroy());
      socket.on('close', () => remote.destroy());
      remote.on('close', () => socket.destroy());
      socket.pipe(remote).pipe(socket);
    });
    outbound.on('response', response => {
      socket.end(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\nConnection: close\r\n\r\n`);
      response.resume();
    });
    outbound.on('error', () => socket.destroy());
    socket.on('close', () => outbound.destroy());
    outbound.end();
  });
  server.shutdown = () => {
    for (const socket of sockets) socket.destroy();
    return new Promise(resolve => server.close(resolve));
  };
  return server;
}
