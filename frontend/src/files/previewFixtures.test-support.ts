// A real 1×1 PNG, shared by API and modal tests.
export const pngBytes = () => Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='), char => char.charCodeAt(0))
