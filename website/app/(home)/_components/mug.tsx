/**
 * The Pandabrew mug, drawn inline so its three leaves can sway like steam.
 *
 * Used on the landing page only, as a sticker over the terminal; everywhere else the
 * logo is the static `/logo.svg`. The sway is the site's one authored motion
 * (DESIGN.md) and stops under `prefers-reduced-motion`. Each leaf group carries its
 * own white sticker backing so the edge sways with the leaf.
 *
 * @param props.className - Sizes and places the drawing.
 */
export function Mug({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 512 512" className={className} aria-hidden="true">
      <defs>
        {/* one bamboo leaf, drawn pointing up from its base at the origin */}
        <path id="leaf" d="M0 0 C-40 -26 -48 -84 -10 -130 C34 -92 36 -36 0 0 Z" />
      </defs>
      {/* white sticker edge: every silhouette shape duplicated in white behind */}
      <g fill="#FFFFFF" stroke="#FFFFFF" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="116" cy="176" r="58" strokeWidth="24" />
        <circle cx="356" cy="176" r="58" strokeWidth="24" />
        <path
          d="M380 262h28a58 58 0 0 1 58 58v16a58 58 0 0 1-58 58h-28"
          fill="none"
          strokeWidth="66"
        />
        <rect x="84" y="168" width="296" height="292" rx="78" strokeWidth="42" />
      </g>
      {/* ears peeking above the rim */}
      <circle cx="116" cy="176" r="58" fill="#1F2421" />
      <circle cx="356" cy="176" r="58" fill="#1F2421" />
      {/* handle */}
      <path
        d="M380 262h28a58 58 0 0 1 58 58v16a58 58 0 0 1-58 58h-28"
        fill="none"
        stroke="#1F2421"
        strokeWidth="48"
        strokeLinecap="round"
      />
      <path
        d="M380 262h28a58 58 0 0 1 58 58v16a58 58 0 0 1-58 58h-28"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="16"
        strokeLinecap="round"
      />
      {/* mug body */}
      <rect
        x="84"
        y="168"
        width="296"
        height="292"
        rx="78"
        fill="#FFFFFF"
        stroke="#1F2421"
        strokeWidth="18"
      />
      {/* rim band and the green tea inside */}
      <ellipse cx="232" cy="192" rx="130" ry="42" fill="#1F2421" />
      <ellipse cx="232" cy="190" rx="107" ry="28" fill="#6DBE5A" />
      {/* bamboo leaves rising out of the tea, swaying like steam; the white backing
          sits inside each group so the sticker edge moves with the leaf */}
      <g strokeLinecap="round" strokeLinejoin="round">
        <g className="steam-leaf [animation-delay:-0.9s] [animation-duration:4.1s]">
          <use
            href="#leaf"
            transform="translate(198 202) rotate(-26) scale(0.78)"
            fill="#FFFFFF"
            stroke="#FFFFFF"
            strokeWidth="20"
          />
          <use
            href="#leaf"
            transform="translate(198 202) rotate(-26) scale(0.78)"
            fill="#6DBE5A"
            stroke="#1F2421"
            strokeWidth="7"
          />
          <path
            d="M197 196 C186 168 181 138 186 110"
            fill="none"
            stroke="#FFFFFF"
            strokeWidth="5"
          />
        </g>
        <g className="steam-leaf">
          <use
            href="#leaf"
            transform="translate(250 196) scale(1.1)"
            fill="#FFFFFF"
            stroke="#FFFFFF"
            strokeWidth="20"
          />
          <use
            href="#leaf"
            transform="translate(250 196) scale(1.1)"
            fill="#6DBE5A"
            stroke="#1F2421"
            strokeWidth="7"
          />
          <path d="M249 190 C240 140 240 88 252 48" fill="none" stroke="#FFFFFF" strokeWidth="6" />
        </g>
        <g className="steam-leaf [animation-delay:-2.1s] [animation-duration:4.6s]">
          <use
            href="#leaf"
            transform="translate(302 202) rotate(22) scale(0.82)"
            fill="#FFFFFF"
            stroke="#FFFFFF"
            strokeWidth="20"
          />
          <use
            href="#leaf"
            transform="translate(302 202) rotate(22) scale(0.82)"
            fill="#6DBE5A"
            stroke="#1F2421"
            strokeWidth="7"
          />
          <path
            d="M303 196 C312 164 320 134 318 106"
            fill="none"
            stroke="#FFFFFF"
            strokeWidth="5"
          />
        </g>
      </g>
      {/* eye patches */}
      <ellipse cx="162" cy="318" rx="46" ry="52" transform="rotate(-14 162 318)" fill="#1F2421" />
      <ellipse cx="302" cy="318" rx="46" ry="52" transform="rotate(14 302 318)" fill="#1F2421" />
      {/* sparkle eyes */}
      <circle cx="171" cy="305" r="13" fill="#FFFFFF" />
      <circle cx="293" cy="305" r="13" fill="#FFFFFF" />
      {/* nose and mouth */}
      <ellipse cx="232" cy="362" rx="17" ry="12" fill="#1F2421" />
      <path
        d="M206 384q13 16 26 0q13 16 26 0"
        fill="none"
        stroke="#1F2421"
        strokeWidth="9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
