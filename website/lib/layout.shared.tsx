import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared'

import { appName, gitConfig } from './shared'

/**
 * The masthead shared by the landing page and the docs: the mug, the name and the GitHub link.
 *
 * Called by the home layout and the docs layout, so both carry the same frame.
 *
 * @returns Options for Fumadocs UI's layouts.
 */
export function baseOptions(): BaseLayoutProps {
  return {
    nav: {
      title: (
        <>
          {/* A decorative mark next to the name: the name is the link text. */}
          <img src="/logo.svg" alt="" width={30} height={30} />
          <span className="text-[1.05rem] font-black tracking-tight">{appName}</span>
        </>
      ),
    },
    githubUrl: `https://github.com/${gitConfig.user}/${gitConfig.repo}`,
  }
}
