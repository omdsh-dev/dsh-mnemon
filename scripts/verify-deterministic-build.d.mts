export function outputHashes(directory?: string, baseDirectory?: string): Promise<Map<string, string>>
export function diffOutputHashes(first: ReadonlyMap<string, string>, second: ReadonlyMap<string, string>): { names: string[]; changed: string[] }
