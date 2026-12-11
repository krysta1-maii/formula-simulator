export type SpinnerSize = 'xs' | 'sm' | 'md';
export type SpinnerTone = 'amber' | 'neutral' | 'ink';

export interface LoadingSpinnerProps {
  readonly size?: SpinnerSize;
  readonly tone?: SpinnerTone;
  readonly label?: string;
  readonly class?: string;
}

const SIZE_PX: Readonly<Record<SpinnerSize, number>> = {
  xs: 12,
  sm: 16,
  md: 28,
};

export function LoadingSpinner(props: LoadingSpinnerProps) {
  const size = (): SpinnerSize => props.size ?? 'sm';
  const tone = (): SpinnerTone => props.tone ?? 'amber';
  const sizePx = (): number => SIZE_PX[size()];
  const label = (): string | undefined => {
    const raw = props.label?.trim();
    return raw && raw.length > 0 ? raw : undefined;
  };
  const className = (): string => {
    const base = `fs01-spinner fs01-spinner--${size()} fs01-spinner--${tone()}`;
    const extra = props.class?.trim();
    return extra ? `${base} ${extra}` : base;
  };

  return (
    <svg
      class={className()}
      viewBox="0 0 24 24"
      width={sizePx()}
      height={sizePx()}
      fill="none"
      role={label() ? 'status' : undefined}
      aria-label={label()}
      aria-hidden={label() ? undefined : 'true'}
      data-spinner-size={size()}
      data-spinner-tone={tone()}
    >
      <circle
        class="spinner-track"
        cx="12"
        cy="12"
        r="9"
        stroke="currentColor"
        stroke-width="2.2"
      />
      <path
        class="spinner-arc-primary"
        d="M 12 3 A 9 9 0 0 1 20.46 15.08"
        stroke="currentColor"
        stroke-width="2.4"
        stroke-linecap="butt"
      />
      <path
        class="spinner-arc-secondary"
        d="M 10.44 20.86 A 9 9 0 0 1 3.31 14.33"
        stroke="currentColor"
        stroke-width="2.2"
        stroke-linecap="butt"
      />
    </svg>
  );
}
