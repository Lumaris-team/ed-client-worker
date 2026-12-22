// The workers use .js import specifiers for .ts sources. Resolve those
// specifiers in Node's built-in TypeScript test runner without a build.
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
registerHooks({resolve(specifier,ctx,next) {
  if (specifier.startsWith('.') && specifier.endsWith('.js') && ctx.parentURL) {
    const source = new URL(specifier.slice(0,-3) + '.ts',ctx.parentURL);
    if (existsSync(source)) return next(source.href,ctx);
  }
  return next(specifier,ctx);
}});
