import type { APIRoute } from 'astro';

export const GET: APIRoute = ({ site }) => new Response(
  `User-agent: Googlebot
User-agent: Google-Extended
User-agent: OAI-SearchBot
User-agent: GPTBot
User-agent: *
Content-Signal: search=yes, ai-input=yes, ai-train=yes
Disallow: /releases/
Disallow: /updates/
Allow: /

Sitemap: ${new URL('/sitemap-index.xml', site)}
`,
  { headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
);
