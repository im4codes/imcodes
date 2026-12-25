/**
 * The Content-Security-Policy the server sends with the web app's HTML.
 *
 * One definition for the server header and for the tests that load the app under the real policy. `blob:` is allowed
 * only where the page itself shows, plays, or reads data it created or fetched from its own API: `img-src` (the composer's
 * attachment preview and the lightbox are `<img src="blob:...">`), `media-src` (server-synthesized TTS `<audio src="blob:...">`),
 * and `connect-src` (the lightbox's Save / Copy read that same blob back with fetch). A blob URL can only name data created
 * by this origin's own scripts; neither source reaches the network, and script, frame and object sources are untouched.
 */
export const APP_CSP_DIRECTIVES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'default-src': ["'self'"],
  // Vite bundles an inline runtime; tighten with hashes in future.
  // 'wasm-unsafe-eval' allows WebAssembly compilation only (for the lazy-loaded Opus codec), never JS eval().
  'script-src': ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'"],
  'style-src': ["'self'", "'unsafe-inline'"],
  'connect-src': ["'self'", 'wss:', 'ws:', 'https://api.github.com', 'https://dl.im.codes', 'blob:'],
  'worker-src': ["'self'", 'blob:'],
  'img-src': ["'self'", 'data:', 'blob:', 'https:'],
  'media-src': ["'self'", 'blob:'],
  'font-src': ["'self'"],
  'frame-ancestors': ["'none'"],
});

export const APP_PERMISSIONS_POLICY = 'camera=(self), microphone=(self), geolocation=()';

export function buildAppContentSecurityPolicy(
  directives: Readonly<Record<string, readonly string[]>> = APP_CSP_DIRECTIVES,
): string {
  return Object.entries(directives).map(([name, sources]) => `${name} ${sources.join(' ')}`).join('; ');
}
