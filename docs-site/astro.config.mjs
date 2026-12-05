import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://troop402.github.io',
  base: '/troop-api',
  integrations: [
    starlight({
      title: 'Troop 402 Carpool Docs',
      description: 'Setup, security, outbound email, and persistent storage guides for Troop 402 Carpool.',
      favicon: '/favicon.svg',
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/troop402/troop-api',
        },
      ],
      sidebar: [
        {
          label: 'Getting Started',
          items: [
            { label: 'Welcome', slug: 'index' },
            { label: 'First-Run Deployment Setup', slug: 'setup/first-run' },
          ],
        },
        {
          label: 'Setup Guides',
          items: [
            { label: 'Outbound Email Setup', slug: 'setup/email' },
            { label: 'Persistent Data Storage', slug: 'setup/storage' },
            { label: 'Hosting & Email Options', slug: 'setup/hosting' },
          ],
        },
        {
          label: 'Configuration & Security',
          items: [
            { label: 'Env Vars vs. App Settings', slug: 'configuration/env-vs-settings' },
          ],
        },
      ],
    }),
  ],
});
