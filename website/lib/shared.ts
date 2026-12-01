import { createGetUrl } from 'fumadocs-core/source'

/** The product's name, shown in the masthead, page titles and social cards. */
export const appName = 'Pandabrew'
/** One sentence that says what Pandabrew is; the default page description. */
export const appDescription =
  'Homebrew-style installs for the apps and tools you build yourself, served from your own private GitHub repository.'
/** The address the site is served from; used for absolute links in metadata and the install command. */
export const siteUrl = 'https://pandabrew.laststance.io'
export const docsRoute = '/docs'
export const docsImageRoute = '/og/docs'

/** Where the source lives; "Edit on GitHub" links and the masthead point here. */
export const gitConfig = {
  user: 'laststance',
  repo: 'pandabrew',
  branch: 'main',
  /** Folder of the docs content inside the repository. */
  contentDir: 'website/content/docs',
}

/** The two ways to install the CLI, as shown on the landing page and in the docs. */
export const installCommands = {
  curl: `curl -fsSL ${siteUrl}/install.sh | bash`,
  npm: 'npm install -g pandabrew',
}

const getImageUrl = createGetUrl(docsImageRoute)

/**
 * Builds the address of a docs page's social card.
 *
 * Called by the docs page's metadata and by the image route that renders the card.
 *
 * @param page - The page's slugs and, on a translated site, its locale.
 * @returns The path segments and the URL of the image.
 */
export function getPageImageUrl(page: { slugs: string[]; locale?: string }) {
  const segments = [...page.slugs, 'image.png']

  return { segments, url: getImageUrl(segments, page.locale) }
}
