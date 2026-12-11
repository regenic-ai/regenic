import { definePlugin, type HostContext, type Plugin } from "@regenic/plugin-host";

export function noopPlugin(name: string): Plugin {
  return definePlugin({
    name,
    apply() {},
  });
}

export function providingPlugin(name: string, service: string): Plugin {
  return definePlugin({
    name,
    apply(ctx) {
      provideNamed(ctx, service, { name });
    },
  });
}

export function injectingPlugin(name: string, service: string, inject: string): Plugin {
  return definePlugin({
    name,
    inject: [inject],
    apply(ctx) {
      provideNamed(ctx, service, { name, source: readNamed(ctx, inject) });
    },
  });
}

/** String service names are valid at runtime; the host `Services` map stays empty. */
function provideNamed(ctx: HostContext, name: string, value: unknown): void {
  (ctx.provide as (service: string, next: unknown) => void)(name, value);
}

function readNamed(ctx: HostContext, name: string): unknown {
  return (ctx.get as (service: string) => unknown)(name);
}
