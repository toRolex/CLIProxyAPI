import { useId } from 'react';

interface ProxyBrandMarkProps {
  size?: number;
  showWordmark?: boolean;
  layout?: 'horizontal' | 'vertical';
  className?: string;
}

export function ProxyBrandMark({
  size = 24,
  showWordmark = false,
  layout = 'horizontal',
  className = '',
}: ProxyBrandMarkProps) {
  const maskId = `proxy-mark-${useId().replace(/:/g, '')}`;
  const isVertical = layout === 'vertical';

  return (
    <span
      className={className}
      aria-label="proxy"
      style={{
        display: 'inline-flex',
        flexDirection: isVertical ? 'column' : 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: isVertical ? '12px' : '9px',
        color: 'var(--text-primary, #ffffff)',
        lineHeight: 1,
      }}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 100 100"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
        style={{ display: 'block', flexShrink: 0 }}
      >
        <defs>
          <mask id={maskId}>
            <rect width="100" height="100" fill="white" />
            <g
              stroke="black"
              strokeWidth="12.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            >
              <path d="M 3 27 C 26 27, 30 50, 44 50" />
              <path d="M 3 73 C 26 73, 30 50, 44 50" />
              <path d="M 42 50 L 58 50" />
              <path d="M 56 50 C 67 50, 68 27, 97 27" />
              <path d="M 56 50 L 97 50" />
              <path d="M 56 50 C 67 50, 68 73, 97 73" />
            </g>
          </mask>
        </defs>
        <circle cx="50" cy="50" r="42" fill="currentColor" mask={`url(#${maskId})`} />
      </svg>
      {showWordmark ? (
        <span
          style={{
            fontSize: isVertical ? '18px' : '15px',
            fontWeight: 700,
            letterSpacing: '-0.025em',
            color: 'currentColor',
          }}
        >
          proxy
        </span>
      ) : null}
    </span>
  );
}
