// web/tokens.js
export const REF_WIDTH = 2560;

export const TOKENS = {
  PHOTO_SATURATION: 0.78,
  PHOTO_CONTRAST: 1.18,
  PHOTO_BRIGHTNESS: 0.88,
  LINE_COLOR: [255, 255, 255],
  ROUTE_WIDTH_FRAC: 0.72,
  ROUTE_TOP_FRAC: 0.095,
  LINE_DILATION_PX: 9,
  LINE_OUTLINE_PX: 15,
  ECHO_OFFSETS: [45, 105, 180, 270, 380],
  ECHO_OPACITIES: [0.85, 0.65, 0.48, 0.32, 0.20],
  ECHO_HALFTHICK: 2.5,
  FOOTER_BAND_FRAC: 0.835,
  FOOTER_BG: [6, 9, 7],
};

export function scaled(value, w) {
  return Math.max(1, Math.round(value * (w / REF_WIDTH)));
}

export const DEFAULT_KNOBS = {
  routeScale: 0.72,
  routeTop: 0.095,
  lineThickness: 9,
  echoIntensity: 1.0,
  darkness: 0.88,
  cutout: true,
  invert: false,
};
