import type { ReactNode } from 'react'

/** One line of the session: a typed command, a line of output, or a remark between them. */
type Line = { kind: 'command' | 'output' | 'remark'; text: string }

/**
 * A terminal window showing a real `panda` session.
 *
 * The landing page's proof: what the CLI prints when a build is published and then
 * installed on another Mac. The text is the CLI's own output, emoji included; only
 * the Registry name is a placeholder. It is static text, so it can be read and copied.
 *
 * @param props.title - Shown in the window's title bar.
 * @param props.lines - The session, top to bottom.
 * @param props.children - Something to pin over the window's corner, such as the mug.
 */
export function Terminal({
  title,
  lines,
  children,
}: {
  title: string
  lines: Line[]
  children?: ReactNode
}) {
  return (
    <div className="relative min-w-0">
      {children}
      <figure className="overflow-hidden rounded-2xl bg-terminal text-terminal-foreground shadow-[0_18px_40px_-24px_rgb(0_0_0/0.55)]">
        <figcaption className="flex items-center gap-2 px-4 py-3 text-xs text-terminal-muted">
          <span aria-hidden="true" className="flex gap-1.5">
            <span className="size-2.5 rounded-full bg-terminal-muted/40" />
            <span className="size-2.5 rounded-full bg-terminal-muted/40" />
            <span className="size-2.5 rounded-full bg-terminal-muted/40" />
          </span>
          <span className="font-mono">{title}</span>
        </figcaption>
        <pre className="overflow-x-auto px-5 pt-1 pb-6 font-mono text-[0.82rem] leading-7 sm:text-[0.88rem]">
          {lines.map((line, index) => (
            <span key={index} className="block">
              {renderLine(line)}
            </span>
          ))}
        </pre>
      </figure>
    </div>
  )
}

/** Draws one line of the session: a command after its prompt, a remark as a comment, output as it is. */
function renderLine(line: Line): ReactNode {
  if (line.kind === 'command') {
    return (
      <>
        <span aria-hidden="true" className="text-bamboo select-none">
          ${' '}
        </span>
        <span className="font-bold text-white">{line.text}</span>
      </>
    )
  }
  if (line.kind === 'remark') return <span className="text-terminal-muted"># {line.text}</span>
  // An empty line still needs a character to keep its height.
  return line.text || ' '
}
