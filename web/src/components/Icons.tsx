export function BrandLogo() {
  return (
    <span className="brand-mark">
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="white"
      >
        <path d="M3 2h19l-4 5H3zm0 8h13l-4 5H3zm0 8h6l-6 5z" />
      </svg>
    </span>
  );
}

function StrokeIcon({ d }: { d: string }) {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={d} />
    </svg>
  );
}

export function ArrowUpRightIcon() {
  return <StrokeIcon d="M5 19 19 5M6 5h13v13" />;
}

export function BackIcon() {
  return <StrokeIcon d="M14 5 7 12l7 7" />;
}

export function SendIcon() {
  return <StrokeIcon d="M21 3 3 10l8 3 3 8 7-18ZM11 13 21 3" />;
}
