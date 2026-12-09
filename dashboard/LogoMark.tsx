import type { SVGProps } from "react";

export function LogoMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 32 32" fill="none" aria-hidden="true" {...props}>
      <defs>
        <linearGradient
          id="oneminute-logo-gradient"
          x1="10"
          y1="4"
          x2="24"
          y2="28"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#2DF2A6" />
          <stop offset="0.5" stopColor="#22C55E" />
          <stop offset="1" stopColor="#BBF7D0" />
        </linearGradient>
      </defs>
      <path
        d="M13 3L7 15H14L10 29L25 13H17L23 3H13Z"
        fill="url(#oneminute-logo-gradient)"
        stroke="#2DF2A6"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        opacity="0.98"
      />
      <path
        d="M13 3L7 15H14L10 29L25 13H17L23 3H13Z"
        fill="none"
        stroke="#A7F3D0"
        strokeWidth="0.9"
        strokeLinejoin="round"
        strokeLinecap="round"
        opacity="0.6"
      />
    </svg>
  );
}
