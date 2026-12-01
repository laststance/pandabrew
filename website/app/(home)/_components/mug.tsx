/**
 * The Pandabrew mug, drawn inline so its two leaves can sway like steam.
 *
 * Used on the landing page only, as a sticker over the terminal; everywhere else the
 * logo is the static `/logo.svg`. The sway is the site's one authored motion
 * (DESIGN.md) and stops under `prefers-reduced-motion`.
 *
 * @param props.className - Sizes and places the drawing.
 */
export function Mug({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 512 512" className={className} aria-hidden="true">
      <g transform="translate(-20 4)">
        <g fill="#FFFFFF" stroke="#FFFFFF" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="128" cy="188" r="52" strokeWidth="16" />
          <circle cx="336" cy="188" r="52" strokeWidth="16" />
          <path
            d="M370 250h30a56 56 0 0 1 56 56v24a56 56 0 0 1-56 56h-30"
            fill="none"
            strokeWidth="62"
          />
          <rect x="88" y="172" width="288" height="284" rx="64" strokeWidth="32" />
        </g>
        <g className="steam-leaf">
          <path d="M214 148c-34-34-34-78-4-112 26 34 30 76 4 112z" fill="#6DBE5A" />
          <path
            d="M214 140c-6-30-6-56-2-84"
            fill="none"
            stroke="#3E8E41"
            strokeWidth="5"
            strokeLinecap="round"
          />
        </g>
        <g className="steam-leaf [animation-delay:-1.3s] [animation-duration:4.4s]">
          <path d="M250 150c-2-44 22-76 62-88 0 40-20 74-62 88z" fill="#6DBE5A" />
          <path
            d="M256 142c12-28 28-48 48-66"
            fill="none"
            stroke="#3E8E41"
            strokeWidth="5"
            strokeLinecap="round"
          />
        </g>
        <circle cx="128" cy="188" r="52" fill="#1F2421" />
        <circle cx="336" cy="188" r="52" fill="#1F2421" />
        <path
          d="M370 250h30a56 56 0 0 1 56 56v24a56 56 0 0 1-56 56h-30"
          fill="none"
          stroke="#1F2421"
          strokeWidth="46"
          strokeLinecap="round"
        />
        <path
          d="M370 250h30a56 56 0 0 1 56 56v24a56 56 0 0 1-56 56h-30"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="16"
          strokeLinecap="round"
        />
        <rect
          x="88"
          y="172"
          width="288"
          height="284"
          rx="64"
          fill="#FFFFFF"
          stroke="#1F2421"
          strokeWidth="16"
        />
        <ellipse cx="170" cy="296" rx="38" ry="47" transform="rotate(-18 170 296)" fill="#1F2421" />
        <ellipse cx="294" cy="296" rx="38" ry="47" transform="rotate(18 294 296)" fill="#1F2421" />
        <circle cx="176" cy="292" r="14" fill="#FFFFFF" />
        <circle cx="288" cy="292" r="14" fill="#FFFFFF" />
        <circle cx="178" cy="294" r="7" fill="#1F2421" />
        <circle cx="286" cy="294" r="7" fill="#1F2421" />
        <ellipse cx="232" cy="346" rx="17" ry="12" fill="#1F2421" />
        <path
          d="M208 368q12 16 24 0q12 16 24 0"
          fill="none"
          stroke="#1F2421"
          strokeWidth="8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <ellipse cx="132" cy="366" rx="22" ry="13" fill="#FFB3C1" />
        <ellipse cx="332" cy="366" rx="22" ry="13" fill="#FFB3C1" />
      </g>
    </svg>
  )
}
