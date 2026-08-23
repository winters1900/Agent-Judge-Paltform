import type { HarnessPlugin, HarnessPluginContext } from './types.ts';

export function createPluginKernel(plugins: HarnessPlugin[] = []) {
  const registered = new Map<string, HarnessPlugin>();
  for (const plugin of plugins) registered.set(plugin.name, plugin);

  return {
    register(plugin: HarnessPlugin) {
      if (registered.has(plugin.name)) throw new Error(`Harness plugin already registered: ${plugin.name}`);
      registered.set(plugin.name, plugin);
    },
    list() {
      return [...registered.keys()];
    },
    async setup(context: HarnessPluginContext) {
      const initialized: HarnessPlugin[] = [];
      try {
        for (const plugin of registered.values()) {
          await plugin.setup?.(context);
          initialized.push(plugin);
        }
      } catch (error) {
        for (const plugin of initialized.reverse()) await plugin.dispose?.(context);
        throw error;
      }
    },
    async dispose(context: HarnessPluginContext) {
      for (const plugin of [...registered.values()].reverse()) await plugin.dispose?.(context);
    },
  };
}
