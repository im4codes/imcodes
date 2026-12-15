export function getEnvCaseInsensitive(env: NodeJS.ProcessEnv | Record<string, string | undefined> | undefined, targetKey: string): string | undefined;
export function resolveCommandOnPath(commandName: string, env?: NodeJS.ProcessEnv): string;
export function resolveNpmCliJs(npmCommand?: string, nodeExecPath?: string, env?: NodeJS.ProcessEnv): string;
export function resolveNpxCliJs(npxCommand?: string, nodeExecPath?: string, env?: NodeJS.ProcessEnv): string;
