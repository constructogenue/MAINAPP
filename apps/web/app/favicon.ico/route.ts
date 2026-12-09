/**
 * No icon is drawn yet, and a browser asks for one on every page. Left to the signed-in catch-all it would go through the shell's
 * whole layout, with all its reads, to learn that.
 */
// Answered at request time. Prerendered, a production build caches the 204 and then rebuilds it with a body, which a 204 may not
// have: every request answered 500 ("Invalid response status code 204"), while `next dev`, which does not prerender, answered 204.
export const dynamic = 'force-dynamic';

export function GET(): Response {
  return new Response(null, { status: 204 });
}
