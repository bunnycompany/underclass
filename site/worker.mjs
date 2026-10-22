/** Root requests from shell clients get the installer; browsers keep the site.
 * Never cache a root response across User-Agent variants. */
/** @type {ExportedHandler<Env>} */
const worker = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/' || !['GET', 'HEAD'].includes(request.method)) {
      return env.ASSETS.fetch(request);
    }
    const shell = /^(?:curl|wget|httpie)(?:\/|\s|$)/i.test(request.headers.get('user-agent') ?? '');
    if (shell) url.pathname = '/install.sh';
    const asset = await env.ASSETS.fetch(new Request(url, request));
    const response = new Response(asset.body, asset);
    response.headers.set('Vary', 'User-Agent');
    response.headers.set('Cache-Control', 'no-store');
    if (shell) response.headers.set('Content-Type', 'text/x-shellscript; charset=utf-8');
    response.headers.set('X-Content-Type-Options', 'nosniff');
    return response;
  },
};
export default worker;
