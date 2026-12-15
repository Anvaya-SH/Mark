import { useId } from 'react';

const surprises = {
  '/pspsps': 'A curious cat peeks over the message box.',
  '/wish': 'Three shooting stars cross the sky.',
  '/fly': 'A paper airplane takes a loop above the message box.',
};

export type Surprise = keyof typeof surprises;

export function isSurprise(text: string): text is Surprise {
  return Object.hasOwn(surprises, text);
}

function Cat() {
  return (
    <svg viewBox="0 0 104 68" className="absolute right-8 -bottom-1.5 w-[96px]" fill="currentColor">
      <g className="peek-cat">
        <path d="M20 65Q15 50 22 33L21 10Q21 5 26 7L41 18Q52 15 63 18L78 7Q83 5 83 10L82 33Q89 50 84 65Z" />
        <path fill="var(--fill-primary-on)" opacity=".22" d="M26 14L36 21L27 27ZM78 14L68 21L77 27Z" />
        <g fill="var(--fill-primary-on)">
          <g className="peek-eyes">
            <ellipse cx="39" cy="39" rx="4.5" ry="6" />
            <ellipse cx="65" cy="39" rx="4.5" ry="6" />
            <circle fill="currentColor" cx="40" cy="37" r="1.5" />
            <circle fill="currentColor" cx="66" cy="37" r="1.5" />
          </g>
          <path d="M49 45Q52 43 55 45L52 48Z" />
          <path d="M52 48Q48 53 45 49M52 48Q56 53 59 49" fill="none" stroke="var(--fill-primary-on)" strokeWidth="1.5" strokeLinecap="round" />
        </g>
        <path d="M26 45L6 41M26 49L8 52M78 45L98 41M78 49L96 52" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        {[19, 67].map((x) => (
          <g key={x} transform={`translate(${x} 54)`}>
            <rect width="18" height="13" rx="6.5" stroke="var(--fill-primary-on)" strokeOpacity=".3" />
            <path d="M6 9v3M12 9v3" stroke="var(--fill-primary-on)" strokeOpacity=".5" strokeLinecap="round" />
          </g>
        ))}
      </g>
    </svg>
  );
}

function Wish() {
  const tail = useId();
  return (
    <svg viewBox="0 0 512 210" className="w-full" fill="currentColor">
      <defs>
        <linearGradient id={tail}>
          <stop stopColor="currentColor" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      {[[64, 88], [169, 53], [250, 156], [344, 68], [387, 134], [453, 39]].map(([x, y]) => (
        <circle key={x} cx={x} cy={y} r="2" opacity=".6" />
      ))}
      {[[121, 136, .75], [234, 92, 1], [331, 162, .55]].map(([x, y, size], i) => (
        <g key={x} transform={`translate(${x} ${y}) scale(${size})`}>
          <g className="wish-star" style={{ animationDelay: `${i * 650}ms` }}>
            <path d="M0-2L168 0L0 2Z" transform="rotate(-24)" fill={`url(#${tail})`} />
            <path d="M0-14Q2-2 14 0Q2 2 0 14Q-2 2-14 0Q-2-2 0-14" />
          </g>
        </g>
      ))}
    </svg>
  );
}

// One curve for both the ink trail and the plane's direction of travel.
const flight = 'M470 184C391 121 247 193 213 99C184 17 316 30 280 99C245 166 97 157 32 35';

function PaperPlane() {
  const trail = useId();
  return (
    <svg viewBox="0 0 512 210" className="w-full" fill="currentColor">
      <mask id={trail}>
        <path className="flight-trail" d={flight} pathLength="1" strokeDasharray="1" fill="none" stroke="white" strokeWidth="6" />
      </mask>
      <path d={flight} mask={`url(#${trail})`} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray="3 7" opacity=".75" />
      <g className="paper-plane" style={{ offsetPath: `path('${flight}')` }}>
        <path d="M-21-17L24 0L-21 17L-13 1Z" />
        <path d="M-13 1L24 0L-5 7L-13 12Z" fill="var(--fill-primary-on)" opacity=".55" />
        <path d="M-13 1L-5 7L-13 12Z" />
      </g>
    </svg>
  );
}

export function ComposerSurprise({ name }: { name: Surprise }) {
  return (
    <div className="composer-surprise pointer-events-none absolute inset-x-0 bottom-full select-none" role="status">
      <span className="sr-only">{surprises[name]}</span>
      <div aria-hidden="true">
        {name === '/pspsps' ? <Cat /> : name === '/wish' ? <Wish /> : <PaperPlane />}
      </div>
    </div>
  );
}
