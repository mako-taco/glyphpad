/** The TypeScript standard library .d.ts files, by file name; build.mjs generates the module. */
declare module 'virtual:typescript-libs' {
  const files: Record<string, string>;
  export default files;
}
