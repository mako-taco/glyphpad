// vscode-oniguruma ships no type declarations; this covers what the TextMate worker uses.
declare module 'vscode-oniguruma' {
  import type { IOnigLib } from 'vscode-textmate';
  export function loadWASM(data: ArrayBuffer | Response | { data: ArrayBuffer | Uint8Array | Response }): Promise<void>;
  export const createOnigScanner: IOnigLib['createOnigScanner'];
  export const createOnigString: IOnigLib['createOnigString'];
}
