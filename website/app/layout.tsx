import './global.css'

import { RootProvider } from 'fumadocs-ui/provider/next'
import type { Metadata } from 'next'
import { Zen_Maru_Gothic } from 'next/font/google'

import { appDescription, appName, siteUrl } from '@/lib/shared'

/** The one typeface of the site (DESIGN.md): heavy weights for display, regular for text. */
const maru = Zen_Maru_Gothic({
  subsets: ['latin'],
  weight: ['400', '500', '700', '900'],
  variable: '--font-maru',
  display: 'swap',
})

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: {
    default: `${appName}: Homebrew for the apps you build yourself`,
    template: `%s · ${appName}`,
  },
  description: appDescription,
  openGraph: { siteName: appName, type: 'website', url: siteUrl },
  twitter: { card: 'summary_large_image' },
}

export default function Layout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="en" className={maru.variable} suppressHydrationWarning>
      <body className="flex min-h-screen flex-col">
        <RootProvider>{children}</RootProvider>
      </body>
    </html>
  )
}
