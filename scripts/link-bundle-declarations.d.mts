export function collectDeclarationAliases(pathsConfig: Record<string, readonly string[]> | undefined, sourceTypesRoot: string): Map<string, string>
export function collectPublicTypeEntryPoints(manifest: Record<string, unknown>): string[]
export function rewriteDeclarationAliases(filename: string, source: string, aliases: ReadonlyMap<string, string>): string
export function linkBundleDeclarations(options?: { root?: string; tsconfigPath?: string; typesConfigPath?: string; manifestPath?: string; sourceTypesRoot?: string; outputTypesRoot?: string; selfHealIncremental?: boolean }): { retainedCount: number; retainedFiles: string[] }
