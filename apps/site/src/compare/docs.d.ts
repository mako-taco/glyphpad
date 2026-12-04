// The demo's document generators, aliased by ../run.ts so every editor gets the same text.
declare module '@demo/docs' {
  export function largeScript(bytes: number): string;
}
