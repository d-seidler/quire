// Line icons (18×18, drawn with the text colour) and buttons that show an icon. The label of an
// icon button stays in the DOM (`.btn-label`, visually hidden with `.icon-only`), so screen
// readers and the page text still have it.

const PATHS = {
  menu: "M3 5h12M3 9h12M3 13h12",
  home: "M3 8.2L9 3l6 5.2V14a1 1 0 0 1-1 1h-3v-4H7v4H4a1 1 0 0 1-1-1z",
  history: "M3.2 9a5.8 5.8 0 1 0 1.9-4.3L3 6.6M3 3.4v3.2h3.2M9 6v3.2l2.2 1.4",
  review: "M4 3.5h10a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H9l-3 2.7v-2.7H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1zM6 6.7h6M6 9.3h4",
  share: "M10.2 6a2.6 2.6 0 1 1-5.2 0a2.6 2.6 0 0 1 5.2 0zM2.8 15c0-2.7 2.1-4.4 4.8-4.4s4.8 1.7 4.8 4.4M14 6.2v4M12 8.2h4",
  logs: "M5 2.8h5.5L14 6.3v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V3.8a1 1 0 0 1 1-1zM6.5 8h5M6.5 10.4h5M6.5 12.8h3",
  download: "M9 3v8M5.8 8L9 11.2L12.2 8M3.5 14.7h11",
  "fit-width": "M3 3.5v11M15 3.5v11M5.5 9h7M7.3 7L5.3 9l2 2M10.7 7l2 2l-2 2",
  "fit-page": "M5 2.8h8a1 1 0 0 1 1 1v10.4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V3.8a1 1 0 0 1 1-1zM9 5.4v7.2M7.4 7L9 5.4L10.6 7M7.4 11L9 12.6L10.6 11",
  source: "M6.5 5.5L3 9l3.5 3.5M11.5 5.5L15 9l-3.5 3.5",
  back: "M7.5 4.5L3 9l4.5 4.5M3.5 9H15",
  "file-new": "M9.5 2.8H5a1 1 0 0 0-1 1v10.4a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V7.3zM9.5 2.8v4.5H14M9 9v4M7 11h4",
  "folder-new": "M2.8 5A1.2 1.2 0 0 1 4 3.8h3.2L8.8 5.6H14a1.2 1.2 0 0 1 1.2 1.2V13a1.2 1.2 0 0 1-1.2 1.2H4A1.2 1.2 0 0 1 2.8 13zM9 8v4M7 10h4",
  upload: "M9 11.500V3.500M5.800 6.500L9 3.300l3.200 3.200M3.500 11.500v2.300a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2.300",
  eye: "M1.8 9S4.4 4.5 9 4.5S16.200 9 16.200 9S13.600 13.500 9 13.500S1.800 9 1.800 9zM11 9a2 2 0 1 1-4 0a2 2 0 0 1 4 0z",
  "mode-editor": "M3 4h12v10H3zM5.500 7h5M5.500 9.200h7M5.500 11.400h4",
  "mode-both": "M2.500 4h13v10h-13zM9 4v10M4.500 7h2.500M4.500 9.200h2.500",
  "mode-pdf": "M5 2.800h5.500L14 6.300v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V3.800a1 1 0 0 1 1-1zM10.300 2.800v3.700H14",
  undo: "M6.500 4L3 7.500L6.500 11M3.500 7.500H11a3.500 3.500 0 0 1 0 7H7",
  redo: "M11.500 4L15 7.500L11.500 11M14.500 7.500H7a3.500 3.500 0 0 0 0 7h4",
  bold: "M5.500 3.500h4.200a2.700 2.700 0 0 1 0 5.400H5.500zM5.500 8.900h5a2.800 2.800 0 0 1 0 5.600h-5z",
  italic: "M8 3.500h5M5 14.500h5M10.600 3.500L7.400 14.500",
  "list-bullet": "M3.500 4.500h.01M3.500 9h.01M3.500 13.500h.01M7 4.500h8M7 9h8M7 13.500h8",
  "list-numbered": "M2.800 3.600l1.200-.8v3.600M2.600 11.800c.3-1.300 2.300-1.100 2 .2c-.1.600-1.200 1.300-2 2.200h2.200M8 4.500h7M8 9h7M8 13.500h7",
  math: "M3 9.500l1.800-.8l2.400 5.300L10.500 4H15M10.500 8.500l4 5M14.500 8.500l-4 5",
  equation: "M2.500 3h13M2.500 15h13M12 6.200V5.500H6.500L9.700 9l-3.200 3.500H12v-.7",
  link: "M7.600 10.400a2.800 2.800 0 0 0 4 0l2.500-2.500a2.800 2.800 0 0 0-4-4l-.9.900M10.400 7.600a2.800 2.800 0 0 0-4 0l-2.500 2.500a2.800 2.800 0 0 0 4 4l.9-.9",
  reference: "M11.700 9a2.700 2.700 0 1 1-5.400 0a2.700 2.700 0 0 1 5.400 0zM11.700 6.300v3.400c0 2.300 3.300 2.200 3.300-.7a6 6 0 1 0-2.500 4.900",
  image: "M3 3.500h12a.8.8 0 0 1 .8.800v9.400a.8.800 0 0 1-.8.800H3a.8.800 0 0 1-.8-.8V4.300a.8.800 0 0 1 .8-.8zM7.200 7.200a1.200 1.200 0 1 1-2.400 0a1.200 1.200 0 0 1 2.400 0zM2.500 13l3.700-3.500l2.500 2.300l3-3.300l4 4",
  table: "M3 3.500h12a.8.800 0 0 1 .8.800v9.400a.8.800 0 0 1-.8.800H3a.8.800 0 0 1-.8-.8V4.300a.8.800 0 0 1 .8-.8zM2.200 7.200h13.600M2.200 10.800h13.600M6.700 7.200v7.300M11.300 7.200v7.300",
  check: "M3.500 9.500l3.500 3.500l7.500-8",
} as const;

export type IconName = keyof typeof PATHS;

const SVG_NS = "http://www.w3.org/2000/svg";

/** A line icon from path data (18×18 grid). */
export function pathIcon(d: string, size = 18): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 18 18");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("ic");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}

export const icon = (name: IconName, size = 18): SVGSVGElement => pathIcon(PATHS[name], size);

/** Puts icon and label into a button; returns the label element for later texts. */
export function iconLabel(button: HTMLElement, name: IconName, options: { iconOnly?: boolean; size?: number } = {}): HTMLSpanElement {
  const label = document.createElement("span");
  label.className = "btn-label";
  button.classList.add("btn-icon");
  if (options.iconOnly) button.classList.add("icon-only");
  button.replaceChildren(icon(name, options.size ?? 16), label);
  return label;
}
