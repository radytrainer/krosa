/**
 * Lets `node --test` read the app's TypeScript and JSX (transpiled only; `pnpm typecheck` checks the
 * types) and its `@/` paths, without a test library of its own.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const src = new URL('../src/', import.meta.url);

// Node 22 gives a CommonJS module loaded through the hooks an empty `require('react')`.
const require = createRequire(import.meta.url);
for (const name of ['react', 'react/jsx-runtime', 'react-dom/server']) require(name);

registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith('@/')) return next(specifier, context);
    const base = fileURLToPath(new URL(specifier.slice(2), src));
    const file = ['.ts', '.tsx'].map((ext) => base + ext).find((path) => existsSync(path));
    return next(file ? pathToFileURL(file).href : specifier, context);
  },
  load(url, context, next) {
    if (!/\.tsx?$/.test(url)) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      fileName: fileURLToPath(url),
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});
