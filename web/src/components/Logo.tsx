/** StockRoom mark: three stacked bars, like steel and tiles stacked in a yard. */
export function LogoMark({ size = 32, title }: { size?: number; title?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      className="logo-mark"
    >
      <rect width="32" height="32" rx="8" fill="var(--brand)" />
      <rect x="7" y="8" width="18" height="4" rx="1.5" fill="var(--brand-ink)" />
      <rect x="7" y="14" width="13" height="4" rx="1.5" fill="var(--brand-ink)" opacity="0.8" />
      <rect x="7" y="20" width="18" height="4" rx="1.5" fill="var(--brand-ink)" />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="wordmark">
      <LogoMark size={28} />
      <span className="wordmark-text">StockRoom</span>
    </span>
  );
}
