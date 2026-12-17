export function isMobile() {
  // we use sm: as the breakpoint for mobile. It's currently set to 640px
  return globalThis.innerWidth < 640;
}

export function isMd() {
  // we use lg: as the breakpoint for desktop. It's currently set to 1024px
  return globalThis.innerWidth >= 768;
}
