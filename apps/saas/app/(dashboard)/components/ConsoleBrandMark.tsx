interface ConsoleBrandMarkProps {
  size?: number;
  className?: string;
}

export function ConsoleBrandMark({ size = 26, className }: ConsoleBrandMarkProps) {
  return (
    <svg
      viewBox="0 0 48 48"
      fill="none"
      style={{ width: size, height: size }}
      aria-hidden="true"
      className={className}
    >
      <defs>
        <linearGradient id="cc-brand-mark-grad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="oklch(0.6 0.18 265)" />
          <stop offset="100%" stopColor="oklch(0.35 0.17 265)" />
        </linearGradient>
      </defs>
      <path
        d="M24 3 L42 10 L42 24 C42 34 34 42 24 45 C14 42 6 34 6 24 L6 10 Z"
        fill="url(#cc-brand-mark-grad)"
      />
      <path
        d="M15 18 C18 23 20 28 19 34"
        stroke="white"
        strokeWidth="2.4"
        strokeLinecap="round"
        fill="none"
        opacity=".95"
      />
      <path
        d="M22 15 C25 21 27 28 25 35"
        stroke="white"
        strokeWidth="2.4"
        strokeLinecap="round"
        fill="none"
        opacity=".95"
      />
      <path
        d="M29 16 C32 22 33 28 31 34"
        stroke="white"
        strokeWidth="2.4"
        strokeLinecap="round"
        fill="none"
        opacity=".95"
      />
    </svg>
  );
}
