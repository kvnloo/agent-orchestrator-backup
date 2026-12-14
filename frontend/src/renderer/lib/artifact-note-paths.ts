/** A session's file as its artifact list names it: where it is now and where it was. */
export type ListedArtifact = { id?: string; path: string; previousPaths?: readonly string[] };

/** Where a session's files are now, and which files were renamed from each earlier path. */
export type ListedArtifactPaths = { paths: ReadonlySet<string>; renamedFrom: ReadonlyMap<string, readonly string[]> };

export function listArtifactPaths(artifacts: readonly ListedArtifact[]): ListedArtifactPaths {
	const renamedFrom = new Map<string, string[]>();
	for (const artifact of artifacts) {
		for (const previous of artifact.id ? artifact.previousPaths ?? [] : []) renamedFrom.set(previous, [...(renamedFrom.get(previous) ?? []), artifact.id!]);
	}
	return { paths: new Set(artifacts.map((artifact) => artifact.path)), renamedFrom };
}

/**
 * Which notes kept by path are this file's. A path it was renamed from is its
 * own only while no listed file has it and no other file was renamed from it.
 * Its own path is shared when another file was renamed from it: notes kept
 * under that path may be either file's, so neither takes them, and they stay
 * in the chat box under that path's name for the user to send or remove.
 */
export function artifactRenameContext(artifact: ListedArtifact, listed: ListedArtifactPaths): { previousPaths: string[]; pathShared: boolean } {
	const previousPaths = (artifact.previousPaths ?? []).filter((previous) => !listed.paths.has(previous)
		&& (listed.renamedFrom.get(previous) ?? []).every((other) => other === artifact.id));
	const pathShared = (listed.renamedFrom.get(artifact.path) ?? []).some((other) => other !== artifact.id);
	return { previousPaths, pathShared };
}
