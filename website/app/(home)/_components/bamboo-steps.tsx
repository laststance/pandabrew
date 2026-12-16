/** One step of the way from a build to an installed app. */
type Step = {
  title: string
  body: string
  /** The command of this step. */
  command: string
  /** Who runs the command: the user's own build tool, or `panda`. */
  note: string
}

/**
 * The three steps as segments of one bamboo stalk: build, publish, install.
 *
 * The stalk is the site's divider motif (DESIGN.md). Here its three segments are the
 * sequence itself, so the steps need no numbers. Used once, on the landing page.
 *
 * @param props.steps - Exactly three steps, in order.
 */
export function BambooSteps({ steps }: { steps: Step[] }) {
  return (
    <ol className="grid grid-cols-1 gap-x-3 gap-y-10 md:grid-cols-3">
      {steps.map((step) => (
        <li key={step.title} className="flex flex-col">
          {/* A segment of the stalk: a rounded bar with a node at its end. */}
          <div aria-hidden="true" className="mb-6 flex h-4 items-stretch gap-1">
            <span className="flex-1 rounded-full bg-bamboo" />
            <span className="w-1.5 rounded-full bg-bamboo-deep" />
          </div>
          <h3 className="text-xl font-black tracking-tight">{step.title}</h3>
          <p className="mt-2 max-w-[38ch] text-muted-foreground">{step.body}</p>
          <p className="mt-5 text-sm font-bold text-muted-foreground">{step.note}</p>
          <code className="mt-1.5 block overflow-x-auto rounded-xl bg-muted px-4 py-3 font-mono text-[0.85rem] whitespace-nowrap">
            {step.command}
          </code>
        </li>
      ))}
    </ol>
  )
}
