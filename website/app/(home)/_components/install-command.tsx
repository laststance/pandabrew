'use client'

import { Check, Copy } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'

/** How long the copy button keeps saying "Copied". */
const COPIED_MS = 2000

/**
 * One shell command in a pill, with a button that copies it.
 *
 * The command is real text, so it can also be selected by hand. The pill is the
 * site's primary action (DESIGN.md), used by {@link InstallCommand} and the steps.
 *
 * @param props.command - The command to show and copy.
 * @param props.tone - `ink` on a light or dark ground, `field` on the bamboo band.
 */
function CommandLine({ command, tone = 'ink' }: { command: string; tone?: 'ink' | 'field' }) {
  const [copied, setCopied] = useState(false)

  // Put the label back after a moment; clear the timer when the pill goes away first.
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), COPIED_MS)
    return () => clearTimeout(timer)
  }, [copied])

  return (
    <div
      className={cn(
        'flex min-w-0 items-center gap-3 rounded-full py-1.5 pr-1.5 pl-5 font-mono text-[0.9rem]',
        tone === 'ink' ? 'bg-primary text-primary-foreground' : 'bg-bamboo-ink text-white',
      )}
    >
      <span aria-hidden="true" className="opacity-60 select-none">
        $
      </span>
      <code className="min-w-0 flex-1 overflow-x-auto py-1 whitespace-nowrap [scrollbar-width:none]">
        {command}
      </code>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        className="shrink-0 rounded-full px-3 font-sans font-bold"
        onClick={() => {
          // The clipboard is unavailable on an insecure origin: then the text stays selectable by hand.
          navigator.clipboard?.writeText(command).then(
            () => setCopied(true),
            () => {},
          )
        }}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        <span aria-live="polite">{copied ? 'Copied' : 'Copy'}</span>
      </Button>
    </div>
  )
}

/**
 * The two ways to install the CLI, as tabs over one command pill.
 *
 * The landing page shows it in the hero and again in the closing band.
 *
 * @param props.commands - The curl and the npm command.
 * @param props.tone - Passed on to {@link CommandLine}.
 */
export function InstallCommand({
  commands,
  tone = 'ink',
}: {
  commands: { curl: string; npm: string }
  tone?: 'ink' | 'field'
}) {
  return (
    <Tabs defaultValue="curl" className="w-full max-w-xl gap-3">
      <TabsList
        aria-label="Ways to install"
        className={cn('rounded-full', tone === 'field' && 'bg-bamboo-ink/15')}
      >
        {(['curl', 'npm'] as const).map((way) => (
          <TabsTrigger
            key={way}
            value={way}
            className={cn(
              // The terminal is the only thing that casts a shadow (DESIGN.md), so the active tab does not.
              'rounded-full px-4 font-bold group-data-[variant=default]/tabs-list:data-active:shadow-none',
              // On the bamboo field the tabs take the field's own ink in both themes.
              tone === 'field' &&
                'text-bamboo-ink/75 hover:text-bamboo-ink data-active:bg-bamboo-ink data-active:text-white dark:text-bamboo-ink/75 dark:hover:text-bamboo-ink dark:data-active:border-transparent dark:data-active:bg-bamboo-ink dark:data-active:text-white',
            )}
          >
            {way}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value="curl">
        <CommandLine command={commands.curl} tone={tone} />
      </TabsContent>
      <TabsContent value="npm">
        <CommandLine command={commands.npm} tone={tone} />
      </TabsContent>
    </Tabs>
  )
}
