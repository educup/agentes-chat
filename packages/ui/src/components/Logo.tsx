import { brand } from "@agenteschat/i18n/brand";
import type { CSSProperties } from "react";
import type { SkyPair } from "../agent/engine.js";
import { cx } from "../cx";
import { ditherUrl } from "../sky/dither";

export function LogoMark({
  size,
  className,
  label,
  sky,
}: {
  size?: number;
  className?: string;
  label?: string;
  sky?: SkyPair;
}) {
  const style: CSSProperties = size ? { width: size, height: size } : {};
  if (sky) {
    style.backgroundImage = `url("${ditherUrl(sky, 12)}")`;
    style.backgroundSize = "100% 100%";
    style.borderRadius = `${brand.iconRadiusPercent}%`;
  }
  return (
    <svg
      viewBox="0 0 100 100"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cx("ac-logo__mark", className)}
      style={style}
    >
      <image href={sky ? brand.facePath : brand.markPath} width="100" height="100" />
    </svg>
  );
}

export interface LogoProps {
  variant?: "main" | "expanded";
  mono?: boolean;
  size?: number;
  compact?: boolean;
  className?: string;
  style?: CSSProperties;
}

export function Logo({ mono, compact, size = 24, className, style }: LogoProps) {
  return (
    <span
      className={cx("ac-logo", mono && "ac-logo--mono", compact && "ac-logo--compact", className)}
      style={{ fontSize: size, ...style }}
      role="img"
      aria-label={brand.name}
    >
      <LogoMark />
      <span aria-hidden="true">{brand.name}</span>
    </span>
  );
}
