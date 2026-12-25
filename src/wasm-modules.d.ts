// `import engine from "x.wasm?module"`: a WebAssembly module compiled at deploy time (Nitro's wasm support).
declare module "*.wasm?module" {
  const compiled: WebAssembly.Module;
  export default compiled;
}
