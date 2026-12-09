import { brand } from "@agenteschat/i18n/brand";
import type { CSSProperties } from "react";
import type { SkyPair } from "../agent/engine.js";
import { cx } from "../cx";

export function LogoMark({
  size,
  className,
  label,
}: {
  size?: number;
  className?: string;
  label?: string;
  sky?: SkyPair;
}) {
  return (
    <img
      src={brand.markPath}
      alt={label ?? ""}
      className={cx("ac-logo__mark", className)}
      style={size ? { width: size, height: size } : undefined}
    />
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
