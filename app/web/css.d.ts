// Ambient module declaration so `import "./app.css"` (a bundler-only,
// side-effect-only import resolved by esbuild — see scripts/build-web.ts)
// type-checks under `tsc --noEmit`. No runtime code: esbuild's CSS loader
// handles the actual import, this file exists purely for the compiler.
declare module "*.css";
