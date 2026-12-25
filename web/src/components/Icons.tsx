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

function StrokeIcon({ d, size = 16 }: { d: string; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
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

export function HomeIcon() {
  return (
    <StrokeIcon d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z" />
  );
}

export function LockIcon() {
  return <StrokeIcon d="M7 11V7a5 5 0 0 1 10 0v4M5 11h14v10H5z" />;
}

export function UnlockIcon() {
  return <StrokeIcon d="M7 11V7a5 5 0 0 1 9.5-2M5 11h14v10H5z" />;
}

export function CheckIcon() {
  return <StrokeIcon d="M20 6 9 17l-5-5" />;
}

export function CloseIcon() {
  return <StrokeIcon d="M18 6 6 18M6 6l12 12" />;
}

export function EditIcon() {
  return <StrokeIcon d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />;
}

export function LogoutIcon() {
  return (
    <StrokeIcon d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
  );
}

export function PlusIcon() {
  return <StrokeIcon d="M12 5v14M5 12h14" />;
}

export function RefreshIcon() {
  return <StrokeIcon d="M21 12a9 9 0 1 1-2.6-6.4L21 8M21 3v5h-5" />;
}

export function DesktopIcon() {
  return <StrokeIcon d="M3 4h18v12H3zM8 20h8M12 16v4" />;
}

export function PhoneIcon() {
  return <StrokeIcon d="M7 2h10v20H7zM11 18h2" />;
}
