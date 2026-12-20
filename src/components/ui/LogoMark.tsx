import React from 'react';
import Svg, { Path, Rect } from 'react-native-svg';

export function LogoMark({ size = 40 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 48 48" fill="none">
      <Rect width="48" height="48" rx="12" fill="#1E40AF" />
      <Path
        d="M14 14V34M14 24L25 14M18.5 20L27 34"
        stroke="#FFFFFF"
        strokeWidth="3.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d="M28 16L36 32M36 16L28 32"
        stroke="#93C5FD"
        strokeWidth="3.2"
        strokeLinecap="round"
      />
    </Svg>
  );
}
