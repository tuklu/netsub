// Popup lab: serves the real extension popup with a mocked chrome API, one iframe per state.
// Run with `bun run lab`, then open http://localhost:5178
import { file } from 'bun';
import { join, normalize } from 'node:path';

const PORT = Number(process.env.LAB_PORT || 5178);
const ROOT = join(import.meta.dir, '..');
const MOCK_TAG = '<script src="/lab/mock-chrome.js"></script>';

function resolveInsideRoot(pathname) {
  const resolved = normalize(join(ROOT, decodeURIComponent(pathname)));
  return resolved.startsWith(ROOT) ? resolved : null;
}

Bun.serve({
  port: PORT,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/') return new Response(file(join(import.meta.dir, 'index.html')));

    const path = resolveInsideRoot(pathname);
    if (!path || !(await file(path).exists())) return new Response('Not found', { status: 404 });

    if (pathname === '/extension/popup/popup.html') {
      const html = await file(path).text();
      const withMock = html.replace('<script src="../build/popup.js">', `${MOCK_TAG}\n    <script src="../build/popup.js">`);
      return new Response(withMock, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    return new Response(file(path));
  },
});

console.info(`popup lab: http://localhost:${PORT}`);
