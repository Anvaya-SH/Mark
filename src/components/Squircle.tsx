import React, { useEffect, useRef, useState } from 'react';
import { generateSquirclePath, generateSquircleRingPath } from '../lib/squircle';

interface SquircleProps extends React.HTMLAttributes<HTMLDivElement> {
  radius?: number;
  strokeWidth?: number;
  strokeColor?: string;
  children: React.ReactNode;
}

/**
 * Renders a continuous Apple-style squircle surface with crisp SVG border ring.
 */
export const Squircle: React.FC<SquircleProps> = ({
  radius = 22,
  strokeWidth = 1,
  strokeColor = 'var(--stroke-primary)',
  className = '',
  style,
  children,
  ...rest
}) => {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const clipPath = size.w > 0 && size.h > 0 ? generateSquirclePath(0, 0, size.w, size.h, radius) : '';
  const ringPath =
    size.w > 0 && size.h > 0 && strokeWidth > 0
      ? generateSquircleRingPath(size.w, size.h, radius, strokeWidth)
      : '';

  return (
    <div
      ref={ref}
      className={`relative overflow-hidden ${className}`}
      style={{
        borderRadius: radius,
        ...(clipPath ? { clipPath: `path('${clipPath}')`, WebkitClipPath: `path('${clipPath}')` } : {}),
        ...style,
      }}
      {...rest}
    >
      {children}
      {ringPath && (
        <svg
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 h-full w-full"
          viewBox={`0 0 ${size.w} ${size.h}`}
          preserveAspectRatio="none"
        >
          <path d={ringPath} fill={strokeColor} fillRule="evenodd" />
        </svg>
      )}
    </div>
  );
};
