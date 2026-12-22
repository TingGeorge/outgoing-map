import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  base: './',

  define: { __BUILT_AT__: JSON.stringify(new Date().toISOString()) },

  server: { strictPort: true },

  optimizeDeps: { include: ['idb', 'exifr', 'fflate', 'maplibre-gl'] },

  plugins: [
    react(),

    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: 'script-defer',
      workbox: {
        globPatterns: ['**/*.{js,css,html,json,jpg,png,svg,woff2,webmanifest}'],
        ignoreURLParametersMatching: [/^utm_/, /^fbclid$/, /^icon-v$/],
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.origin === 'https://fonts.googleapis.com',
            handler: 'StaleWhileRevalidate',
            options: { cacheName: 'google-fonts-css' },
          },
          {
            urlPattern: ({ url }) => url.origin === 'https://fonts.gstatic.com',
            handler: 'CacheFirst',
            options: {
              cacheName: 'google-fonts-files',
              cacheableResponse: { statuses: [0, 200] },
              expiration: { maxEntries: 40, maxAgeSeconds: 60 * 60 * 24 * 365 },
            },
          },
        ],
      },
      manifest: {
        name: '登山回憶',
        short_name: '登山回憶',
        description: '把一趟登山的軌跡和照片做成日誌，並在立體地形上重播。',
        lang: 'zh-Hant',
        start_url: './',
        scope: './',
        display: 'standalone',
        orientation: 'any',
        background_color: '#FFFFFF',
        theme_color: '#FFFFFF',
        icons: [
          { src: 'icon-192.png?icon-v=2', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: 'icon-512.png?icon-v=2', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: 'icon-maskable-512.png?icon-v=2', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
    }),
  ],

  test: {
    environment: 'happy-dom',
    include: ['src/**/*.test.{ts,tsx}', 'tests/unit/**/*.test.{ts,tsx}'],
  },
})
